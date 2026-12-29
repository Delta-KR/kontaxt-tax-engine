import { describe, expect, it } from 'vitest';
import { compareFundingObservation, TRANSFER_AMOUNT_MAX_LENGTH } from '../transfer-review';
import { USDC_CONTRACT, type WalletActivity, type WalletActivityResult } from '../activity';

// Authored examples for comparison semantics, not an exchange export or a verified receipt.
const FROM = `0x${'a'.repeat(40)}`;
const TO = `0x${'b'.repeat(40)}`;
const HASH = `0x${'c'.repeat(64)}`;
const MAX = (1n << 256n) - 1n;
function row(patch: Partial<WalletActivity> = {}): WalletActivity {
  return { sourceId: `ethereum:1:${HASH}:0`, chainId: 1, transactionHash: HASH, logIndex: 0,
    blockNumber: 100, blockHash: `0x${'d'.repeat(64)}`, timestamp: '2026-09-09T01:00:00Z', token: USDC_CONTRACT,
    from: FROM, to: TO, direction: 'in', rawAmount: '1234567', amount: '1.234567', decimals: 6, eventStatus: 'finalized-log', raw: {}, ...patch };
}
function result(activities = [row()], patch: Partial<WalletActivityResult> = {}): WalletActivityResult {
  return { scope: { address: TO, token: USDC_CONTRACT, start: '2026-09-09T10:00', end: '2026-09-09T11:00' },
    source: 'Blockscout / PublicNode', fetchedAt: '2026-09-09T03:00:00Z', status: 'complete', coverageBasis: 'provider-pages', reason: null,
    finalized: { number: 200, hash: `0x${'e'.repeat(64)}`, timestamp: '2026-09-09T02:00:00Z' },
    requestedBlocks: { from: 100, to: 199 }, checkedRanges: [{ from: 100, to: 199 }], uncheckedFromBlock: null,
    pendingFinality: false, metadataAvailable: true, activities, ...patch };
}
const input = { transactionHash: HASH, from: FROM, to: TO, amount: '1.234567', isTransferAmount: true };
function checked(snapshot = result(), observation: unknown = input) {
  const review = compareFundingObservation(snapshot, observation);
  expect(review.ok).toBe(true);
  if (!review.ok) throw new Error('Expected valid observation');
  return review;
}

describe('user-entered fields against existing provider ERC-20 logs', () => {
  it('compares all fields without changing data or asserting ownership/authenticity', () => {
    const snapshot = result(); const before = JSON.stringify(snapshot);
    const review = checked(snapshot);
    expect(review).toMatchObject({ ownership: 'unverified', provenance: 'user-entered', evidence: 'provider-log' });
    expect(review.candidates[0]).toMatchObject({ from: { state: 'equal' }, to: { state: 'equal' }, amount: { state: 'equal' } });
    expect(JSON.stringify(snapshot)).toBe(before);
    expect(review).not.toHaveProperty('transactions');
  });
  it('leaves hash-only fields unknown, without a combined match result', () => {
    const review = checked(result(), { transactionHash: HASH.toUpperCase().replace('0X', '0x') });
    expect(review.candidates[0]).toMatchObject({ from: { state: 'unknown' }, to: { state: 'unknown' }, amount: { state: 'unknown' } });
    expect(review).not.toHaveProperty('matched');
  });
  it('retains every same-hash log even when addresses and quantities conflict', () => {
    const other = row({ sourceId: `ethereum:1:${HASH}:1`, logIndex: 1, from: TO, to: FROM, rawAmount: '7000000' });
    const review = checked(result([row(), other]));
    expect(review.candidates).toHaveLength(2);
    expect(review.candidates[1]).toMatchObject({ from: { state: 'different' }, to: { state: 'different' }, amount: { state: 'different', observed: '7' } });
    expect(review).not.toHaveProperty('selected'); expect(review).not.toHaveProperty('total');
  });
  it('does not reverse source/destination from query direction or an exchange address role', () => {
    for (const direction of ['in', 'out', 'self'] as const) {
      const review = checked(result([row({ direction })], { scope: { ...result().scope, address: FROM } }));
      expect(review.candidates[0].from.state).toBe('equal'); expect(review.candidates[0].to.state).toBe('equal');
    }
  });
  it('preserves separate log indexes with identical economic values', () => {
    const review = checked(result([row(), row({ logIndex: 1, sourceId: `ethereum:1:${HASH}:1` })]));
    expect(review.candidates.map((candidate) => candidate.logIndex)).toEqual([0, 1]);
    expect(review.candidates.map((candidate) => candidate.amount.state)).toEqual(['equal', 'equal']);
  });
  it('does not sum partial values to match a transaction-wide amount', () => {
    const review = checked(result([row({ rawAmount: '60000000' }), row({ rawAmount: '40000000', logIndex: 1, sourceId: 'second' })]), { ...input, amount: '100' });
    expect(review.candidates.map((candidate) => candidate.amount.state)).toEqual(['different', 'different']);
    expect(review).not.toHaveProperty('total');
  });
  it('normalizes address case without treating it as ownership evidence', () => {
    const review = checked(result(), { ...input, from: FROM.toUpperCase().replace('0X', '0x') });
    expect(review.candidates[0].from.state).toBe('equal'); expect(review.ownership).toBe('unverified');
  });
  it('compares beyond IEEE-754 precision using raw integer strings, not the display amount', () => {
    const review = checked(result([row({ rawAmount: '9007199254740993000001', amount: 'incorrect display text' })]), { ...input, amount: '9007199254740993.000001' });
    expect(review.candidates[0].amount).toMatchObject({ state: 'equal', observed: '9007199254740993.000001' });
    expect(checked(result([row({ rawAmount: '9007199254740993000002' })]), { ...input, amount: '9007199254740993.000001' }).candidates[0].amount.state).toBe('different');
  });
  it.each([false, undefined])('requires an explicit transfer-amount confirmation (%s)', (confirmation) => {
    expect(checked(result(), { ...input, isTransferAmount: confirmation }).candidates[0].amount).toMatchObject({ state: 'unknown', reason: 'amount-basis' });
  });
  it('does not turn missing decimals, a blank quantity, or null input into zero', () => {
    expect(checked(result([row({ decimals: null, amount: null })])).candidates[0].amount).toMatchObject({ state: 'unknown', reason: 'decimals-missing', observed: null });
    expect(checked(result(), { ...input, amount: '  ' }).candidates[0].amount).toMatchObject({ state: 'unknown', reason: 'not-provided', input: null });
    expect(compareFundingObservation(result(), { ...input, amount: null }).ok).toBe(false);
  });
  it('preserves zero and zero decimals and checks each candidate precision separately', () => {
    expect(checked(result([row({ rawAmount: '0', decimals: 0 })]), { ...input, amount: '0' }).candidates[0].amount.state).toBe('equal');
    const review = checked(result([row({ decimals: 6 }), row({ logIndex: 1, sourceId: 'second', decimals: 3 })]));
    expect(review.candidates.map((candidate) => candidate.amount.state)).toEqual(['equal', 'unknown']);
    expect(review.candidates[1].amount.reason).toBe('precision');
  });
  it('does not round excess fractional digits, including trailing zeros', () => {
    expect(checked(result(), { ...input, amount: '1.2345670' }).candidates[0].amount.reason).toBe('precision');
  });
  it('compares the uint256 boundary and rejects an amount above it', () => {
    const snapshot = result([row({ rawAmount: MAX.toString(), decimals: 0 })]);
    expect(checked(snapshot, { ...input, amount: MAX.toString() }).candidates[0].amount.state).toBe('equal');
    expect(checked(snapshot, { ...input, amount: (MAX + 1n).toString() }).candidates[0].amount).toMatchObject({ state: 'unknown', reason: 'range' });
    expect(checked(result([row({ rawAmount: (MAX + 1n).toString() })])).candidates[0].amount.reason).toBe('provider-value');
  });
  it.each(['-1', '+1', '1e3', 'NaN', 'Infinity', '1,000', '.1', '1.', '1'.repeat(TRANSFER_AMOUNT_MAX_LENGTH + 1)])('rejects malformed or oversized decimal input %s', (amount) => {
    const review = compareFundingObservation(result(), { ...input, amount });
    expect(review.ok).toBe(false);
  });
  it('rejects malformed identities and extra properties', () => {
    for (const patch of [{ transactionHash: FROM }, { from: HASH }, { to: 'https://example.com' }, { direction: 'deposit' }]) {
      expect(compareFundingObservation(result(), { ...input, ...patch }).ok).toBe(false);
    }
  });
  it('searches only this chain/token snapshot and never uses time/amount similarities', () => {
    const rows = [row({ transactionHash: `0x${'f'.repeat(64)}` }), row({ chainId: 10 as 1 }), row({ token: FROM })];
    expect(checked(result(rows)).candidates).toEqual([]);
  });
  it.each(['complete', 'partial'] as const)('returns an empty candidate list without claiming an absent transfer (%s)', (status) => {
    const review = checked(result([], { status, pendingFinality: true }));
    expect(review.candidates).toEqual([]); expect(review.ownership).toBe('unverified');
    expect(review).not.toHaveProperty('complete'); expect(review).not.toHaveProperty('transferMissing');
  });
});
