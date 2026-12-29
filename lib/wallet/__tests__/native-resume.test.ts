import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { mergeNativeResults, NATIVE_RESUME_TTL, type NativeCheckpoint } from '../native-resume';
import { signNativeContinuation, verifyNativeContinuation } from '../native-resume.server';
import { nativeActivityCsv } from '../native-activity';
import { nativeResumeFixture, NATIVE_QA_ADDRESS, NATIVE_QA_OWNER } from '@/lib/testing/native-resume-fixtures';
const now = Date.parse('2026-09-10T00:00:00Z'); const secret = 'synthetic-existing-finish-secret';
const scope = { address: NATIVE_QA_ADDRESS, start: '2026-09-10T07:00', end: '2026-09-10T08:00' };
const hash = `0x${'b'.repeat(64)}`;
const checkpoint: NativeCheckpoint = { scope, startedAt: now, expiresAt: now + NATIVE_RESUME_TTL,
  anchor: { number: 1100, hash, timestamp: now / 1000 - 1000 }, from: 990, to: 1010, coveredFrom: 1011,
  cursor: { block_number: 1000, index: 9 }, last: { candidate: { hash, block_number: 1000, position: 9, timestamp: new Date(now - 2000_000).toISOString(), from: { hash: scope.address }, to: null }, fingerprint: 'a'.repeat(64) }, count: 2, rounds: 1, pendingFinality: false };
const chain = 'a'.repeat(32);
describe('native continuation integrity and bounds', () => {
  it('authenticates complete scope and owner without serializing raw transactions or secrets', () => {
    const token = signNativeContinuation(NATIVE_QA_OWNER, chain, checkpoint, secret);
    expect(verifyNativeContinuation(token, NATIVE_QA_OWNER, secret, now + 1000)).toEqual({ version: 1, owner: NATIVE_QA_OWNER, chain, checkpoint });
    expect(token.length).toBeLessThan(8192); expect(token).not.toContain(secret);
  });
  it.each(['owner', 'scope', 'anchor', 'count', 'rounds', 'cursor', 'fingerprint', 'expiry', 'version'])('rejects unsigned mutation of %s', (kind) => {
    const token = signNativeContinuation(NATIVE_QA_OWNER, chain, checkpoint, secret); const [body, signature] = token.split('.'); const value = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (kind === 'owner') value.owner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    if (kind === 'scope') value.checkpoint.scope.end = '2026-09-10T09:00';
    if (kind === 'anchor') value.checkpoint.anchor.number++;
    if (kind === 'count') value.checkpoint.count++;
    if (kind === 'rounds') value.checkpoint.rounds++;
    if (kind === 'cursor') value.checkpoint.cursor.index--;
    if (kind === 'fingerprint') value.checkpoint.last.fingerprint = 'b'.repeat(64);
    if (kind === 'expiry') value.checkpoint.expiresAt++;
    if (kind === 'version') value.version = 2;
    expect(verifyNativeContinuation(`${Buffer.from(JSON.stringify(value)).toString('base64url')}.${signature}`, NATIVE_QA_OWNER, secret, now)).toBeNull();
  });
  it('rejects another owner/key, expired/future token, oversize, wrong domain and malformed signature', () => {
    const token = signNativeContinuation(NATIVE_QA_OWNER, chain, checkpoint, secret); const body = token.split('.')[0];
    for (const candidate of ['', 'x'.repeat(8193), token + 'x', `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`]) expect(verifyNativeContinuation(candidate, NATIVE_QA_OWNER, secret, now)).toBeNull();
    expect(verifyNativeContinuation(token, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', secret, now)).toBeNull();
    expect(verifyNativeContinuation(token, NATIVE_QA_OWNER, 'other', now)).toBeNull();
    expect(verifyNativeContinuation(token, NATIVE_QA_OWNER, secret, checkpoint.expiresAt)).toBeNull();
    expect(verifyNativeContinuation(token, NATIVE_QA_OWNER, secret, now - 1)).toBeNull();
    const invalid = signNativeContinuation(NATIVE_QA_OWNER, chain, { ...checkpoint, cursor: { ...checkpoint.cursor, index: 8 } }, secret);
    expect(verifyNativeContinuation(invalid, NATIVE_QA_OWNER, secret, now)).toBeNull();
  });
});
describe('cumulative native memory results and CSV', () => {
  it('merges same query, counts each fee once and exports cumulative scope without cursor token', () => {
    const first = nativeResumeFixture(scope, 1, now); const second = nativeResumeFixture(scope, 2, now);
    const result = mergeNativeResults(mergeNativeResults(null, first), second);
    expect(result.activities).toHaveLength(3); expect(first.activities).toHaveLength(2);
    expect(result.activities.reduce((n, row) => n + BigInt(row.addressFeeWei), 0n)).toBe(3n * 21000000147000n);
    const csv = nativeActivityCsv(result); expect(csv).toContain('누적 거래 수'); expect(csv).toContain('1234567890123456789'); expect(csv).not.toContain('synthetic-continuation');
    expect(csv.match(/ethereum:1:transaction:/g)).toHaveLength(3);
    // A provider boundary duplicate is safe only when its complete selected value agrees.
    second.activities.unshift(first.activities[1]); expect(mergeNativeResults(first, second).activities).toHaveLength(3);
  });
  it.each(['scope', 'anchor', 'chain', 'round', 'count', 'expiry', 'id-conflict', 'position-conflict', 'lost-record'])('preserves prior result when %s is incompatible', (kind) => {
    const first = nativeResumeFixture(scope, 1, now); const second = nativeResumeFixture(scope, 2, now); const before = JSON.stringify(first);
    if (kind === 'scope') second.scope = { ...scope, end: '2026-09-10T09:00' };
    if (kind === 'anchor') second.finalized.hash = hash;
    if (kind === 'chain') second.progress.chain = 'b'.repeat(32);
    if (kind === 'round') second.progress.round++;
    if (kind === 'count') second.progress.previousCount++;
    if (kind === 'expiry') second.progress.expiresAt++;
    if (kind === 'id-conflict') second.activities = [{ ...first.activities[0], addressFeeWei: '1' }];
    if (kind === 'position-conflict') second.activities[0].transactionIndex = first.activities[0].transactionIndex;
    if (kind === 'lost-record') second.activities = [];
    expect(() => mergeNativeResults(first, second)).toThrow(); expect(JSON.stringify(first)).toBe(before);
  });
});
