import { syntheticExmoSpotHistory } from '@/lib/testing/exmo-spot-ledger-fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { issueDirectSpotLedgerReceipt, verifyDirectSpotLedgerReceipt, DIRECT_SPOT_LEDGER_RECEIPT_TTL } from './direct-spot-ledger-receipt.server';
import { syntheticCcxtSpotHistory } from '@/lib/testing/ccxt-spot-ledger-fixtures';
import { CCXT_SPOT_LEDGER_PROVIDERS } from './ccxt-spot-ledger';
import { reviewedSpotLedgerResultSchema } from './reviewed-spot-ledger';
import { directSpotHistoryResultSchema } from './direct-spot-history.types';
const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const now = Date.parse('2026-09-09T01:00:02Z');
const secret = 'synthetic-ledger-secret-only';
function result() {
  return directSpotHistoryResultSchema.parse({ schemaVersion: 1, ownerId: owner, exchangeSlug: 'pionex', adapterId: 'direct:pionex', adapterVersion: '2026-09-09.1', credentialFingerprint: 'a'.repeat(64),
    scope: { exchangeSlug: 'pionex', symbol: 'BTC/USDT', startDate: '2026-09-08', endDate: '2026-09-08' },
    requestedRange: { startTime: Date.parse('2026-09-07T15:00:00Z'), endTime: Date.parse('2026-09-08T14:59:59.999Z') },
    requestedAt: '2026-09-09T01:00:00Z', fetchedAt: '2026-09-09T01:00:01Z', status: 'single-page', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
    numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 0, recordsOutsideRange: 0, records: [],
  });
}
afterEach(() => vi.unstubAllEnvs());
describe('direct ledger immutable owner-bound receipt', () => {
  it('accepts exactly the signed source snapshot under the original owner', () => {
    const page = result(), token = issueDirectSpotLedgerReceipt(page, now, secret)!;
    expect(verifyDirectSpotLedgerReceipt(token, structuredClone(page), owner, now, secret)).toBe(true);
    const reversed = Object.fromEntries(Object.entries(page).reverse());
    expect(verifyDirectSpotLedgerReceipt(token, directSpotHistoryResultSchema.parse(reversed), owner, now, secret)).toBe(true);
    expect(verifyDirectSpotLedgerReceipt(token, page, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', now, secret)).toBe(false);
    expect(verifyDirectSpotLedgerReceipt(token, page, owner, now, 'other-secret')).toBe(false);
    expect(token).not.toContain(page.credentialFingerprint);
  });
  it.each([['before issue', -1, false], ['last millisecond', DIRECT_SPOT_LEDGER_RECEIPT_TTL - 1, true], ['expiry', DIRECT_SPOT_LEDGER_RECEIPT_TTL, false], ['NaN', NaN, false]] as const)('enforces receipt time: %s', (_, delta, valid) => {
    const page = result(), token = issueDirectSpotLedgerReceipt(page, now, secret)!;
    expect(verifyDirectSpotLedgerReceipt(token, page, owner, now + delta, secret)).toBe(valid);
  });
  it.each(['credentialFingerprint', 'fetchedAt', 'scope', 'recordsOutsideRange'] as const)('detects a changed %s even when the source schema still passes', (field) => {
    const page = result(), token = issueDirectSpotLedgerReceipt(page, now, secret)!;
    if (field === 'credentialFingerprint') page.credentialFingerprint = 'b'.repeat(64);
    if (field === 'fetchedAt') page.fetchedAt = new Date(now).toISOString();
    if (field === 'scope') page.scope.symbol = 'ETH/USDT';
    if (field === 'recordsOutsideRange') { page.recordsOutsideRange = 1; page.recordsReceived = 1; }
    expect(directSpotHistoryResultSchema.safeParse(page).success).toBe(true);
    expect(verifyDirectSpotLedgerReceipt(token, page, owner, now, secret)).toBe(false);
  });
  it('rejects malformed, oversized, corrupted and cross-domain signatures', () => {
    const page = result(), token = issueDirectSpotLedgerReceipt(page, now, secret)!, [body, signature] = token.split('.');
    const wrongDomain = `${body}.${createHmac('sha256', secret).update('kontaxt:wallet-bitcoin-history-continuation:v1:' + body).digest('base64url')}`;
    for (const invalid of ['', 'a'.repeat(2049), `${body}=.${signature}`, `${body}.${signature}=`, `${body}.abc`, `_${token}`, wrongDomain]) {
      expect(verifyDirectSpotLedgerReceipt(invalid, page, owner, now, secret)).toBe(false);
    }
  });
  it('rejects a correctly signed invalid envelope', () => {
    const page = result(), good = issueDirectSpotLedgerReceipt(page, now, secret)!;
    const envelope = JSON.parse(Buffer.from(good.split('.')[0], 'base64url').toString());
    for (const changes of [{ version: 2 }, { expiresAt: now + 99999999 }, { issuedAt: now + 1 }, { extra: true }]) {
      const body = Buffer.from(JSON.stringify({ ...envelope, ...changes })).toString('base64url');
      const token = `${body}.${createHmac('sha256', secret).update('kontaxt:direct-spot-ledger:v1:' + body).digest('base64url')}`;
      expect(verifyDirectSpotLedgerReceipt(token, page, owner, now, secret)).toBe(false);
    }
  });
  it('does not silently create a signing secret or issue a future result', () => {
    vi.stubEnv('LEDGER_SIGNING_SECRET', '');
    expect(issueDirectSpotLedgerReceipt(result(), now)).toBeNull();
    expect(issueDirectSpotLedgerReceipt(result(), now - 2000, secret)).toBeNull();
    expect(verifyDirectSpotLedgerReceipt('anything', result(), owner, now)).toBe(false);
  });
});


describe('receipt binding for reviewed CCXT contracts', () => {
  it.each([...CCXT_SPOT_LEDGER_PROVIDERS, 'exmo'] as const)('binds %s provider, raw row, owner and encoded numeric pointers', slug => {
    const page = (slug === 'exmo' ? syntheticExmoSpotHistory(owner) : syntheticCcxtSpotHistory(owner, slug));
    const token = issueDirectSpotLedgerReceipt(page, now, secret)!;
    expect(verifyDirectSpotLedgerReceipt(token, page, owner, now, secret)).toBe(true);
    const reordered = Object.fromEntries(Object.entries(page).reverse());
    expect(verifyDirectSpotLedgerReceipt(token, reviewedSpotLedgerResultSchema.parse(reordered), owner, now, secret)).toBe(true);
    for (const edit of ['raw', 'pointer', 'scope', 'owner', 'adapter'] as const) {
      const changed = structuredClone(page);
      if (edit === 'raw') changed.records[0].rawJson = '{}';
      if (edit === 'pointer') changed.records[0].jsonNumberPaths.push('/unused');
      if (edit === 'scope') changed.credentialFingerprint = 'b'.repeat(64);
      if (edit === 'owner') changed.ownerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      if (edit === 'adapter') Object.assign(changed, { adapterId: page.adapterId === 'gate' ? 'mexc' : 'gate' });
      expect(verifyDirectSpotLedgerReceipt(token, changed, owner, now, secret)).toBe(false);
    }
    expect(verifyDirectSpotLedgerReceipt(token, result(), owner, now, secret)).toBe(false);
    const nativeToken = issueDirectSpotLedgerReceipt(result(), now, secret)!;
    expect(verifyDirectSpotLedgerReceipt(nativeToken, page, owner, now, secret)).toBe(false);
  });
  it('does not sign a generic raw provider outside the reviewed list', () => {
    const page = syntheticCcxtSpotHistory(owner);
    const unsupported = { ...page, exchangeSlug: 'gate-eu', adapterId: 'gateeu', scope: { ...page.scope, exchangeSlug: 'gate-eu' } };
    expect(reviewedSpotLedgerResultSchema.safeParse(unsupported).success).toBe(false);
    expect(() => issueDirectSpotLedgerReceipt(unsupported, now, secret)).toThrow();
  });
});
