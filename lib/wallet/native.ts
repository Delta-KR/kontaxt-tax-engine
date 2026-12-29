import 'server-only';
import { z } from 'zod';
import { BLOCKSCOUT_ORIGIN } from './blockscout';
import { createWalletRpc, WalletReadError, type WalletRpc } from './ethereum';
import { walletTimeRange } from './activity';
import { nativeScopeSchema, type NativeActivityResult, type NativeScope, type NativeActivity } from './native-activity';
import { canonicalBlockSchema, nativeCandidateSchema, rpcHash, safeInteger, verifyNativeTransaction, type NativeBlock } from './native-verify';
import { nativeCheckpointSchema, sameNativeScope, NATIVE_MAX_TOTAL, NATIVE_MAX_ROUNDS, NATIVE_RESUME_TTL, type NativeCheckpoint } from './native-resume';
import { nativeFingerprint } from './native-resume.server';

const MAX_REQUESTS = 100;
const MAX_MILLISECONDS = 40_000;
const PAGE_TIMEOUT = 12_000;
const MAX_PAGES = 10;
const MAX_ACTIVITIES = 100;
const malformed = '제공처의 거래 형식을 확인하지 못했어요. 확인한 기록까지만 표시해요.';
const limit = '이번 요청의 조회 한도에 도달했어요. 확인한 거래까지만 표시해요.';
export class NativeInvalidationError extends WalletReadError {}
export type NativeBatchResult = NativeActivityResult & { checkpoint: NativeCheckpoint | null; invalidated: boolean; verificationFailed: boolean };
// The official address endpoint accepts a (block_number, index) keyset pair.
// Its returned cursor includes unused sort fields; reject unknown/unbounded data.
export const nativeCursorSchema = z.object({
  block_number: safeInteger, index: safeInteger, items_count: safeInteger.max(50).optional(),
  value: z.string().regex(/^\d{1,78}$/).optional(), hash: rpcHash.optional(),
  inserted_at: z.string().max(40).refine((s) => /Z$/.test(s) && Number.isFinite(Date.parse(s))).optional(),
  fee: z.string().regex(/^\d{1,78}$/).optional(),
}).strict();
export type NativeCursor = z.infer<typeof nativeCursorSchema>;
export type NativePageReader = (scope: NativeScope, cursor: NativeCursor) => Promise<unknown>;
const pageSchema = z.object({ items: z.array(z.unknown()).max(50), next_page_params: z.unknown() });

export function createNativePageReader(fetcher: typeof fetch = fetch): NativePageReader {
  return async (rawScope, rawCursor) => {
    const scope = nativeScopeSchema.parse(rawScope); const cursor = nativeCursorSchema.parse(rawCursor);
    const url = new URL(`/api/v2/addresses/${scope.address}/transactions`, BLOCKSCOUT_ORIGIN);
    url.searchParams.set('block_number', String(cursor.block_number));
    url.searchParams.set('index', String(cursor.index));
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), PAGE_TIMEOUT);
    try {
      const response = await fetcher(url, { cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (!response.ok) throw new Error('provider');
      const reader = response.body?.getReader(); if (!reader) throw new Error('body');
      let bytes = 0; let text = ''; const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read(); if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 512_000) throw new Error('response size');
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); }
      return JSON.parse(text);
    } catch {
      throw new WalletReadError('조회 제공처에 연결하지 못했어요. 잠시 후 다시 시도하거나 탐색기에서 공개 내역을 확인해 주세요.');
    } finally { clearTimeout(timeout); }
  };
}

/** Public indexed candidates + independent canonical transaction/receipt checks. */
export async function readEthereumNative(rawScope: NativeScope, options: {
  rpc?: WalletRpc; pageReader?: NativePageReader; now?: number; clock?: () => number; resume?: NativeCheckpoint;
} = {}): Promise<NativeBatchResult> {
  const checked = nativeScopeSchema.safeParse(rawScope); const now = options.now ?? Date.now();
  const resume = options.resume ? nativeCheckpointSchema.parse(options.resume) : null;
  if (resume && (!checked.success || !sameNativeScope(checked.data, resume.scope) || resume.expiresAt <= now
    || resume.startedAt > now || resume.expiresAt !== resume.startedAt + NATIVE_RESUME_TTL
    || resume.count >= NATIVE_MAX_TOTAL || resume.rounds >= NATIVE_MAX_ROUNDS)) throw new WalletReadError('이어 조회의 범위나 유효 시간이 달라요. 기존 결과를 저장하고 새로 조회해 주세요.');
  const range = checked.success ? walletTimeRange(checked.data, resume?.startedAt ?? now) : null;
  if (!checked.success || !range) throw new WalletReadError('주소와 기간을 확인해 주세요. 최근 24시간 안에서 최대 6시간을 조회할 수 있어요.');
  const scope = checked.data; const transport = options.rpc ?? createWalletRpc();
  const pageReader = options.pageReader ?? createNativePageReader();
  const clock = options.clock ?? Date.now; const started = clock(); let requests = 0;
  function budget(timeout: number, final = false) {
    // Reserve one 5-second RPC for a final canonical anchor check. A normal
    // request-limit stop must not erase already verified individual records.
    if (requests >= MAX_REQUESTS - (final ? 0 : 1)
      || clock() - started + timeout + (final ? 0 : 5000) > MAX_MILLISECONDS) throw new WalletReadError(limit);
    requests++;
  }
  async function rpc(method: string, params: unknown[], final = false) {
    budget(5000, final); return transport(method, params);
  }
  const blocks = new Map<number, NativeBlock>();
  async function block(tag: number | 'finalized', fresh = false) {
    if (typeof tag === 'number' && !fresh && blocks.has(tag)) return blocks.get(tag)!;
    const parsed = canonicalBlockSchema.safeParse(await rpc('eth_getBlockByNumber', [typeof tag === 'number' ? `0x${tag.toString(16)}` : tag, false], fresh));
    if (!parsed.success || (typeof tag === 'number' && parsed.data.number !== tag)) throw new WalletReadError(malformed);
    blocks.set(parsed.data.number, parsed.data); return parsed.data;
  }
  if (await rpc('eth_chainId', []) !== '0x1') throw new WalletReadError('Ethereum 메인넷 응답을 확인하지 못했어요.');
  let finalized: NativeBlock;
  if (resume) {
    finalized = await block(resume.anchor.number);
    if (finalized.hash !== resume.anchor.hash || finalized.timestamp !== resume.anchor.timestamp) {
      throw new NativeInvalidationError('기존 조회의 확정 기준 블록이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.');
    }
  } else {
    finalized = await block('finalized');
    if (finalized.timestamp > now / 1000 || now / 1000 - finalized.timestamp > 3600) throw new WalletReadError('최신 확정 블록을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.');
  }
  const result: NativeBatchResult = {
    scope, source: 'Blockscout / PublicNode', fetchedAt: new Date(now).toISOString(), status: 'partial', coverageBasis: 'provider-pages',
    reason: null, finalized: { number: finalized.number, hash: finalized.hash, timestamp: new Date(finalized.timestamp * 1000).toISOString() },
    requestedBlocks: null, checkedRanges: [], uncheckedFromBlock: null, pendingFinality: resume?.pendingFinality ?? range.end > finalized.timestamp + 1, activities: [], checkpoint: null, invalidated: false, verificationFailed: false,
  };
  if (range.start > finalized.timestamp) { result.reason = '선택한 기간이 아직 확정되지 않았어요. 시간이 지난 뒤 다시 조회해 주세요.'; return result; }
  const floor = Math.max(0, finalized.number - 10800);
  if (!resume && (await block(floor)).timestamp > range.start) throw new WalletReadError('조회 가능한 최근 블록 범위를 벗어났어요. 시작 시각을 더 늦게 골라 주세요.');
  async function lowerBound(timestamp: number) {
    let lo = floor; let hi = finalized.number + 1;
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if ((await block(mid)).timestamp < timestamp) lo = mid + 1; else hi = mid; }
    return lo;
  }
  const from = resume?.from ?? await lowerBound(range.start); const to = resume?.to ?? Math.min(finalized.number, (await lowerBound(range.end)) - 1);
  if (resume && (from > to || to > finalized.number || resume.coveredFrom < from || resume.coveredFrom > to + 1
    || resume.cursor.block_number !== resume.last.candidate.block_number || resume.cursor.index !== resume.last.candidate.position
    || resume.cursor.block_number < from || resume.cursor.block_number > to)) throw new WalletReadError(malformed);
  result.requestedBlocks = from <= to ? { from, to } : null; result.uncheckedFromBlock = from;
  let cursor: NativeCursor = resume?.cursor ?? { block_number: to + 1, index: 0 };
  let previousBlock = cursor.block_number; let previousIndex = cursor.index; let coveredFrom = resume?.coveredFrom ?? to + 1;
  let lastVerified: NativeCheckpoint['last'] | null = resume?.last ?? null;
  let lastCursor = resume?.cursor ?? null;
  if (resume) {
    const candidate = nativeCandidateSchema.parse(resume.last.candidate);
    const canonical = await block(candidate.block_number);
    const verified = verifyNativeTransaction(scope.address, candidate,
      await rpc('eth_getTransactionByHash', [candidate.hash]), await rpc('eth_getTransactionReceipt', [candidate.hash]), canonical);
    if (nativeFingerprint(verified) !== resume.last.fingerprint) {
      throw new NativeInvalidationError('이어 읽을 기준 거래의 값이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.');
    }
  }
  result.checkedRanges = coveredFrom <= to ? [{ from: coveredFrom, to }] : [];
  const identities = new Map<string, NativeActivity>(); const candidateKeys = new Map<string, string>();
  const seenCursors = new Set<string>();
  let continuable = true;
  function unsafe(message = malformed): never { continuable = false; throw new WalletReadError(message); }
  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
    try {
      budget(PAGE_TIMEOUT); const parsed = pageSchema.safeParse(await pageReader(scope, cursor));
      if (!parsed.success) unsafe();
      const page = parsed.data;
      // Validate the entire already-received page before spending the RPC budget.
      // Otherwise an unvisited out-of-order tail could be skipped by a mid-page
      // checkpoint even though every row processed so far was individually valid.
      let scanBlock = previousBlock; let scanIndex = previousIndex;
      const scanIds = new Map<string, string>(); const scanPositions = new Map<string, string>();
      let scanLast: z.infer<typeof nativeCandidateSchema> | null = null;
      for (const raw of page.items) {
        const item = nativeCandidateSchema.safeParse(raw); if (!item.success) unsafe();
        const c = item.data;
        if ((c.from.hash !== scope.address && c.to?.hash !== scope.address && !(c.to === null && c.created_contract?.hash === scope.address))
          || c.block_number > scanBlock || (c.block_number === scanBlock && c.position > scanIndex) || c.block_number > to) unsafe();
        const position = `${c.block_number}:${c.position}`; const fingerprint = nativeFingerprint(c);
        if ((scanIds.has(c.hash) && scanIds.get(c.hash) !== fingerprint)
          || (scanPositions.has(position) && scanPositions.get(position) !== c.hash)) unsafe();
        scanIds.set(c.hash, fingerprint); scanPositions.set(position, c.hash);
        scanBlock = c.block_number; scanIndex = c.position; scanLast = c;
      }
      if (page.next_page_params !== null) {
        const next = nativeCursorSchema.safeParse(page.next_page_params);
        if (!next.success || !scanLast || next.data.block_number !== scanLast.block_number || next.data.index !== scanLast.position
          || (next.data.hash !== undefined && next.data.hash !== scanLast.hash)
          || (next.data.block_number === cursor.block_number && next.data.index === cursor.index)
          || seenCursors.has(`${next.data.block_number}:${next.data.index}`)) unsafe('다음 페이지를 확인하지 못했어요. 이 결과는 일부 거래만 포함해요.');
      }
      let boundary: z.infer<typeof nativeCandidateSchema> | null = null;
      for (const raw of page.items) {
        const parsedCandidate = nativeCandidateSchema.safeParse(raw);
        // Pending/malformed candidates must not become an empty completed page.
        if (!parsedCandidate.success) unsafe();
        const candidate = parsedCandidate.data;
        if (candidate.from.hash !== scope.address && candidate.to?.hash !== scope.address
          && !(candidate.to === null && candidate.created_contract?.hash === scope.address)) unsafe();
        if (candidate.block_number > previousBlock || (candidate.block_number === previousBlock && candidate.position > previousIndex)
          || candidate.block_number > to) unsafe();
        previousBlock = candidate.block_number; previousIndex = candidate.position; boundary = candidate;
        if (candidate.block_number < from) continue;
        if (resume && candidate.hash === resume.last.candidate.hash) {
          if (nativeFingerprint(candidate) !== nativeFingerprint(resume.last.candidate)) unsafe();
          continue;
        }
        const fingerprint = JSON.stringify(candidate); const existing = candidateKeys.get(candidate.hash);
        if (existing) { if (existing !== fingerprint) unsafe(); continue; }
        if (identities.size >= MAX_ACTIVITIES || identities.size + (resume?.count ?? 0) >= NATIVE_MAX_TOTAL) throw new WalletReadError(limit);
        const canonical = await block(candidate.block_number);
        const tx = await rpc('eth_getTransactionByHash', [candidate.hash]);
        const receipt = await rpc('eth_getTransactionReceipt', [candidate.hash]);
        let activity: NativeActivity;
        try { activity = verifyNativeTransaction(scope.address, candidate, tx, receipt, canonical); }
        catch (error) { unsafe(error instanceof WalletReadError ? error.message : malformed); }
        // Commit individual verified rows now. Coverage is advanced only after
        // the entire page and continuation boundary pass below.
        identities.set(activity.sourceId, activity); candidateKeys.set(candidate.hash, fingerprint);
        lastVerified = { candidate, fingerprint: nativeFingerprint(activity) };
        lastCursor = { block_number: candidate.block_number, index: candidate.position };
      }
      if (boundary) {
        const canonical = await block(boundary.block_number);
        if (canonical.timestamp !== Date.parse(boundary.timestamp) / 1000
          || canonical.transactions[boundary.position] !== boundary.hash) unsafe();
      }
      const next = page.next_page_params === null ? null : nativeCursorSchema.safeParse(page.next_page_params);
      if (next !== null && !next.success) unsafe();
      if (next?.success) {
        const key = `${next.data.block_number}:${next.data.index}`;
        if (!boundary || seenCursors.has(key) || (next.data.block_number === cursor.block_number && next.data.index === cursor.index)
          || next.data.block_number !== boundary.block_number || next.data.index !== boundary.position
          || (next.data.hash !== undefined && next.data.hash !== boundary.hash)) unsafe('다음 페이지를 확인하지 못했어요. 이 결과는 일부 거래만 포함해요.');
        seenCursors.add(key);
      }
      const exhausted = next === null || (boundary !== null && boundary.block_number < from);
      coveredFrom = exhausted ? from : Math.max(from, Math.min(coveredFrom, boundary!.block_number + 1));
      result.checkedRanges = coveredFrom <= to ? [{ from: coveredFrom, to }] : [];
      if (exhausted) {
        result.status = 'complete'; result.uncheckedFromBlock = null;
        if (from > to) result.reason = '선택한 기간에 포함되는 확정 블록이 없어요.';
        break;
      }
      cursor = next!.data!;
      if (pageNumber === MAX_PAGES - 1) result.reason = '최대 10페이지를 확인했어요. 조회하지 못한 이전 구간이 남아 있어요.';
    } catch (error) { result.reason = error instanceof WalletReadError ? error.message : malformed; break; }
  }
  try {
    const anchor = await block(finalized.number, true);
    if (anchor.hash !== finalized.hash || anchor.timestamp !== finalized.timestamp) {
      result.invalidated = true;
      throw new Error('changed');
    }
  } catch {
    result.status = 'partial'; result.reason = result.invalidated
      ? '확정 기준 블록이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.'
      : '조회 기준 블록을 다시 확인하지 못했어요. 추가 결과는 반영하지 않았으니 잠시 후 다시 시도해 주세요.';
    identities.clear(); result.checkedRanges = []; result.uncheckedFromBlock = from;
    result.verificationFailed = true;
  }
  if (result.pendingFinality && result.status === 'complete') { result.status = 'partial'; result.reason = '최근 확정 전 구간은 제외했어요. 시간이 지난 뒤 같은 기간을 다시 조회해 주세요.'; }
  result.activities = [...identities.values()].sort((a, b) => b.blockNumber - a.blockNumber || b.transactionIndex - a.transactionIndex);
  const count = (resume?.count ?? 0) + result.activities.length; const rounds = (resume?.rounds ?? 0) + 1;
  if (continuable && !result.verificationFailed && result.status === 'partial' && result.uncheckedFromBlock !== null && lastVerified && lastCursor
    && count < NATIVE_MAX_TOTAL && rounds < NATIVE_MAX_ROUNDS) {
    result.checkpoint = { scope, startedAt: resume?.startedAt ?? now, expiresAt: resume?.expiresAt ?? now + NATIVE_RESUME_TTL,
      anchor: { number: finalized.number, hash: finalized.hash, timestamp: finalized.timestamp }, from, to, coveredFrom,
      cursor: lastCursor, last: lastVerified, count, rounds, pendingFinality: result.pendingFinality };
  }
  if (result.status === 'partial' && (count >= NATIVE_MAX_TOTAL || rounds >= NATIVE_MAX_ROUNDS)) result.reason = '누적 조회 한도에 도달했어요. 확인한 결과를 저장하고, 남은 기간은 나누어 조회해 주세요.';
  if (!continuable) result.reason = `${result.reason ?? malformed} 순회 순서를 확인할 수 없어 이어 조회는 중단했어요. 현재 자료를 저장하고 같은 기간을 새로 조회해 주세요.`;
  return result;
}
