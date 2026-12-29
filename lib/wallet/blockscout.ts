import 'server-only';
import { z } from 'zod';
import { createWalletRpc, WalletReadError, type WalletRpc } from './ethereum';
import { erc20TimeRange, formatTokenAmount, walletScopeSchema, type WalletActivity, type WalletActivityResult, type WalletScope } from './activity';
import { finalizedBlockRange } from './block-range';

import { erc20CheckpointSchema, sameErc20Scope, ERC20_MAX_TOTAL, ERC20_MAX_ROUNDS, ERC20_RESUME_TTL, type Erc20Checkpoint } from './erc20-resume';
import { erc20Fingerprint } from './erc20-resume.server';

export const BLOCKSCOUT_ORIGIN = 'https://eth.blockscout.com';
const MAX_PAGES = 10;
const MAX_ACTIVITIES = 100;
const MAX_REQUESTS = 100;
const MAX_BYTES = 512_000;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase());
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase());
const quantity = z.string().regex(/^0x[0-9a-fA-F]+$/).max(80).transform((s) => Number(BigInt(s))).pipe(integer);
const decimals = z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(0).max(255)).nullable();
const cursorSchema = z.object({ block_number: integer, index: integer, items_count: integer.optional() }).strict();
type Cursor = z.infer<typeof cursorSchema>;
const transferSchema = z.object({
  block_hash: hash, block_number: integer, log_index: integer.max(Number.MAX_SAFE_INTEGER - 1), transaction_hash: hash,
  timestamp: z.string().max(40).refine((s) => /Z$/.test(s) && Number.isFinite(Date.parse(s))),
  from: z.object({ hash: address }), to: z.object({ hash: address }),
  token: z.object({ address_hash: address, type: z.literal('ERC-20'), decimals }),
  total: z.object({ value: z.string().regex(/^\d{1,78}$/).refine((s) => BigInt(s) < 2n ** 256n), decimals }),
  type: z.enum(['token_transfer', 'token_minting', 'token_burning']),
});
const pageSchema = z.object({ items: z.array(transferSchema).max(50), next_page_params: cursorSchema.nullable() });
export type WalletPageReader = (scope: WalletScope, cursor: Cursor | null) => Promise<unknown>;
const invalid = '제공처의 기록 형식을 확인하지 못했어요. 이 구간은 조회 완료로 처리하지 않았어요.';

export function createBlockscoutPageReader(fetcher: typeof fetch = fetch): WalletPageReader {
  return async (scope, cursor) => {
    const checked = walletScopeSchema.parse(scope);
    const url = new URL(`/api/v2/addresses/${checked.address}/token-transfers`, BLOCKSCOUT_ORIGIN);
    url.searchParams.set('type', 'ERC-20');
    // Filter token locally: the provider's documented token filter can time out
    // on active router addresses. Never follow an arbitrary next-page URL.
    if (cursor) for (const [key, value] of Object.entries(cursorSchema.parse(cursor))) url.searchParams.set(key, String(value));
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetcher(url, { cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (!response.ok) throw new Error('provider');
      const reader = response.body?.getReader(); if (!reader) throw new Error('body');
      let size = 0; let text = ''; const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read(); if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_BYTES) throw new Error('size');
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); }
      return JSON.parse(text);
    } catch {
      throw new WalletReadError('조회 제공처에 연결하지 못했어요. 잠시 후 다시 시도하거나 탐색기에서 공개 내역을 확인해 주세요.');
    } finally { clearTimeout(timer); }
  };
}

export class Erc20InvalidationError extends WalletReadError {}
class CanonicalHeaderConflictError extends WalletReadError {}
export type Erc20BatchResult = WalletActivityResult & { checkpoint: Erc20Checkpoint | null; invalidated: boolean; verificationFailed: boolean };

/** Indexed ERC-20 rows + canonical headers; completeness is provider-pages only. */
export async function readEthereumTransfers(rawScope: WalletScope, options: {
  rpc?: WalletRpc; pageReader?: WalletPageReader; now?: number; clock?: () => number; resume?: Erc20Checkpoint;
} = {}): Promise<Erc20BatchResult> {
  const checked = walletScopeSchema.safeParse(rawScope); const now = options.now ?? Date.now();
  const resume = options.resume ? erc20CheckpointSchema.parse(options.resume) : null;
  if (resume && (!checked.success || !sameErc20Scope(checked.data, resume.scope) || resume.expiresAt <= now
    || resume.startedAt > now || resume.expiresAt !== resume.startedAt + ERC20_RESUME_TTL
    || resume.count >= ERC20_MAX_TOTAL || resume.rounds >= ERC20_MAX_ROUNDS)) throw new WalletReadError('이어 조회의 범위나 유효 시간이 달라요. 기존 결과를 저장하고 새로 조회해 주세요.');
  const time = checked.success ? erc20TimeRange(checked.data, resume?.startedAt ?? now) : null;
  if (!checked.success || !time) throw new WalletReadError('주소와 기간을 확인해 주세요. 과거 기간에서 한 번에 최대 31일을 조회할 수 있어요.');
  const scope = checked.data; const transport = options.rpc ?? createWalletRpc(); const pages = options.pageReader ?? createBlockscoutPageReader();
  const clock = options.clock ?? Date.now; const started = clock(); let requests = 0;
  function budget(timeout = 5000, final = false) {
    if (requests >= MAX_REQUESTS - (final ? 0 : 1) || clock() - started + timeout + (final ? 0 : 5000) > 40_000)
      throw new WalletReadError('이번 요청의 조회 한도에 도달했어요. 확인한 기록까지만 표시해요.');
    requests++;
  }
  const cache = new Map<number, { number: number; hash: string; timestamp: number }>();
  async function block(tag: number | 'finalized', fresh = false) {
    if (typeof tag === 'number' && !fresh && cache.has(tag)) return cache.get(tag)!;
    budget(5000, fresh);
    const data = z.object({ number: quantity, hash, timestamp: quantity }).safeParse(await transport('eth_getBlockByNumber', [typeof tag === 'number' ? `0x${tag.toString(16)}` : tag, false]));
    if (!data.success || (typeof tag === 'number' && data.data.number !== tag)) throw new WalletReadError(invalid);
    if (!fresh) for (const known of cache.values()) {
      if ((known.number < data.data.number && known.timestamp >= data.data.timestamp)
        || (known.number > data.data.number && known.timestamp <= data.data.timestamp)
        || (known.number === data.data.number && (known.hash !== data.data.hash || known.timestamp !== data.data.timestamp))) throw new CanonicalHeaderConflictError(invalid);
    }
    cache.set(data.data.number, data.data); return data.data;
  }
  budget(); if (await transport('eth_chainId', []) !== '0x1') throw new WalletReadError('Ethereum 메인넷 응답을 확인하지 못했어요.');
  const finalized = await block(resume?.anchor.number ?? 'finalized');
  if (resume) {
    if (finalized.hash !== resume.anchor.hash || finalized.timestamp !== resume.anchor.timestamp)
      throw new Erc20InvalidationError('기존 조회의 확정 기준 블록이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.');
  } else if (finalized.timestamp > now / 1000 || now / 1000 - finalized.timestamp > 3600) throw new WalletReadError('최신 확정 블록을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.');
  const result: Erc20BatchResult = {
    scope, source: 'Blockscout / PublicNode', fetchedAt: new Date(now).toISOString(), status: 'partial', coverageBasis: 'provider-pages', reason: null,
    finalized: { number: finalized.number, hash: finalized.hash, timestamp: new Date(finalized.timestamp * 1000).toISOString() },
    requestedBlocks: null, checkedRanges: [], uncheckedFromBlock: null, pendingFinality: resume?.pendingFinality ?? time.end > finalized.timestamp + 1,
    metadataAvailable: true, activities: [], checkpoint: null, invalidated: false, verificationFailed: false,
  };
  if (time.start > finalized.timestamp) { result.reason = '선택한 기간이 아직 확정되지 않았어요. 시간이 지난 뒤 다시 조회해 주세요.'; return result; }
  // Resumes use the signed, already verified boundaries and original eligibility
  // time. Future validation uses the original query time while continuation expiry uses now.
  const { from, to } = resume ?? await finalizedBlockRange(finalized, time, block);
  if (resume && (from > to || to > finalized.number || resume.coveredFrom < from || resume.coveredFrom > to + 1
    || resume.cursor.block_number !== resume.last.candidate.block_number || resume.cursor.index !== resume.last.candidate.log_index
    || resume.cursor.block_number < from || resume.cursor.block_number > to)) throw new WalletReadError(invalid);
  result.requestedBlocks = from <= to ? { from, to } : null; result.uncheckedFromBlock = from;
  let cursor: Cursor = resume?.cursor ?? { block_number: to + 1, index: 0 };
  let coveredFrom = resume?.coveredFrom ?? to + 1;
  let lastVerified = resume?.last ?? null; let lastCursor: Cursor | null = resume?.cursor ?? null;
  if (resume) {
    const previous = resume.last.candidate; const canonical = await block(previous.block_number);
    if (canonical.hash !== previous.block_hash || canonical.timestamp !== Date.parse(previous.timestamp) / 1000)
      throw new Erc20InvalidationError('이어 읽을 기준 로그의 블록이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.');
    // The exclusive log-index cursor immediately above the signed last row must
    // return that row first. Missing/ill-formed index data is not proof of reorg.
    budget(8000); const replay = pageSchema.safeParse(await pages(scope, { block_number: previous.block_number, index: previous.log_index + 1 }));
    if (!replay.success || !replay.data.items.length) throw new WalletReadError('이어 읽을 기준 로그를 확인하지 못했어요. 기존 결과는 유지했으니 잠시 후 다시 시도해 주세요.');
    const first = replay.data.items[0];
    if (first.block_number !== previous.block_number || first.log_index !== previous.log_index)
      throw new WalletReadError('이어 읽을 기준 로그가 응답에 없어요. 기존 결과를 유지했으니 다시 조회해 주세요.');
    if (erc20Fingerprint(first) !== resume.last.fingerprint)
      throw new Erc20InvalidationError('이어 읽을 기준 로그의 값이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.');
  }
  result.checkedRanges = coveredFrom <= to ? [{ from: coveredFrom, to }] : [];
  const identities = new Map<string, WalletActivity>(); const seenCursors = new Set<string>();
  const processed = new Map<string, string>(); let advanced = false; let continuable = true;
  function unsafe(message = invalid): never { continuable = false; throw new WalletReadError(message); }
  if (from > to) { result.status = 'complete'; result.uncheckedFromBlock = null; result.reason = '선택한 기간에 포함되는 확정 블록이 없어요.'; }
  for (let pageNumber = 0; from <= to && pageNumber < MAX_PAGES; pageNumber++) {
    try {
      budget(8000); const rawPage = await pages(scope, cursor); const parsed = pageSchema.safeParse(rawPage);
      if (!parsed.success) unsafe();
      const page = parsed.data; const providerRows = (rawPage as { items: z.input<typeof transferSchema>[] }).items;
      // Preflight the full page before accepting even one row. An invalid tail
      // cannot be skipped later using a checkpoint from the valid-looking prefix.
      let previousBlock = cursor.block_number; let previousIndex = cursor.index; let previousTime = Infinity;
      const positions = new Map<string, string>(); const keys = new Map<string, string>();
      for (const [index, row] of page.items.entries()) {
        const timestamp = Date.parse(row.timestamp) / 1000; const fp = erc20Fingerprint(row);
        const position = `${row.block_number}:${row.log_index}`; const id = `${row.transaction_hash}:${row.log_index}`;
        if (row.block_number > previousBlock || (row.block_number === previousBlock && (index === 0 ? row.log_index >= previousIndex : row.log_index > previousIndex))
          || row.block_number > to || timestamp > previousTime || (row.from.hash !== scope.address && row.to.hash !== scope.address)
          || row.total.decimals !== row.token.decimals || (positions.has(position) && positions.get(position) !== fp)
          || (keys.has(id) && keys.get(id) !== fp) || (processed.has(id) && processed.get(id) !== fp)) unsafe();
        positions.set(position, fp); keys.set(id, fp); previousBlock = row.block_number; previousIndex = row.log_index; previousTime = timestamp;
      }
      const boundary = page.items.at(-1); const next = page.next_page_params;
      if (next && (!boundary || next.block_number !== boundary.block_number || next.index !== boundary.log_index
        || seenCursors.has(`${next.block_number}:${next.index}`) || (next.block_number === cursor.block_number && next.index === cursor.index))) unsafe('다음 페이지를 확인하지 못했어요. 이 결과는 일부 기록만 포함해요.');
      for (const [rowIndex, row] of page.items.entries()) {
        const id = `${row.transaction_hash}:${row.log_index}`; if (processed.has(id)) continue;
        const selected = row.block_number >= from && row.type === 'token_transfer' && row.token.address_hash === scope.token;
        if (selected && (identities.size >= MAX_ACTIVITIES || identities.size + (resume?.count ?? 0) >= ERC20_MAX_TOTAL))
          throw new WalletReadError('이번 요청의 조회 한도에 도달했어요. 확인한 기록까지만 표시해요.');
        const canonical = await block(row.block_number);
        if (canonical.hash !== row.block_hash || canonical.timestamp !== Date.parse(row.timestamp) / 1000) unsafe('블록 정보가 달라 조회를 멈췄어요. 같은 기간을 다시 조회해 주세요.');
        // An older block proves completion only if its time also precedes start.
        if ((row.block_number >= from && (canonical.timestamp < time.start || canonical.timestamp >= time.end))
          || (row.block_number < from && canonical.timestamp >= time.start)) unsafe();
        if (row.block_number < from) continue;
        if (selected) {
          const precision = row.total.decimals; const rawAmount = BigInt(row.total.value).toString(); const original = providerRows[rowIndex];
          const activity: WalletActivity = {
            sourceId: `ethereum:1:${id}`, chainId: 1, transactionHash: row.transaction_hash, logIndex: row.log_index, blockNumber: row.block_number,
            blockHash: row.block_hash, timestamp: new Date(canonical.timestamp * 1000).toISOString(), token: scope.token,
            from: row.from.hash, to: row.to.hash, direction: row.from.hash === row.to.hash ? 'self' : row.from.hash === scope.address ? 'out' : 'in',
            rawAmount, amount: precision === null ? null : formatTokenAmount(rawAmount, precision), decimals: precision, eventStatus: 'finalized-log', raw: {
              block_hash: original.block_hash, block_number: original.block_number, log_index: original.log_index,
              transaction_hash: original.transaction_hash, timestamp: original.timestamp, type: original.type,
              from: { hash: original.from.hash }, to: { hash: original.to.hash }, total: original.total,
              token: { address_hash: original.token.address_hash, type: original.token.type, decimals: original.token.decimals },
            },
          };
          identities.set(activity.sourceId, activity);
        }
        processed.set(id, erc20Fingerprint(row));
        lastVerified = { candidate: row, fingerprint: erc20Fingerprint(row) };
        lastCursor = { block_number: row.block_number, index: row.log_index }; advanced = true;
      }
      if (next) seenCursors.add(`${next.block_number}:${next.index}`);
      const exhausted = next === null || (boundary !== undefined && boundary.block_number < from);
      coveredFrom = exhausted ? from : Math.max(from, Math.min(coveredFrom, boundary!.block_number + 1));
      result.checkedRanges = coveredFrom <= to ? [{ from: coveredFrom, to }] : [];
      if (exhausted) { result.status = 'complete'; result.uncheckedFromBlock = null; break; }
      cursor = next!;
      if (pageNumber === MAX_PAGES - 1) result.reason = '최대 10페이지를 확인했어요. 조회하지 못한 이전 구간이 남아 있어요.';
    } catch (error) {
      if (error instanceof CanonicalHeaderConflictError) continuable = false;
      result.reason = error instanceof WalletReadError ? error.message : invalid; break;
    }
  }
  try {
    const anchor = await block(finalized.number, true);
    if (anchor.hash !== finalized.hash || anchor.timestamp !== finalized.timestamp) { result.invalidated = true; throw new Error('changed'); }
  } catch {
    result.status = 'partial'; result.reason = result.invalidated
      ? '확정 기준 블록이 달라졌어요. 누적 결과를 비웠으니 같은 기간을 새로 조회해 주세요.'
      : '조회 기준 블록을 다시 확인하지 못했어요. 추가 결과는 반영하지 않았으니 잠시 후 다시 시도해 주세요.';
    result.checkedRanges = []; result.uncheckedFromBlock = from; identities.clear(); result.verificationFailed = true;
  }
  if (result.status === 'partial' && result.reason && !advanced && (continuable || !resume)) result.verificationFailed = true;
  if (result.pendingFinality && result.status === 'complete') { result.status = 'partial'; result.reason = '최근 확정 전 구간은 제외했어요. 시간이 지난 뒤 같은 기간을 다시 조회해 주세요.'; }
  result.activities = [...identities.values()].sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
  result.metadataAvailable = result.activities.every((row) => row.decimals !== null);
  const count = (resume?.count ?? 0) + result.activities.length; const rounds = (resume?.rounds ?? 0) + 1;
  if (continuable && !result.verificationFailed && result.status === 'partial' && result.uncheckedFromBlock !== null && lastVerified && lastCursor
    && count < ERC20_MAX_TOTAL && rounds < ERC20_MAX_ROUNDS) {
    result.checkpoint = { scope, startedAt: resume?.startedAt ?? now, expiresAt: resume?.expiresAt ?? now + ERC20_RESUME_TTL,
      anchor: { number: finalized.number, hash: finalized.hash, timestamp: finalized.timestamp }, from, to, coveredFrom,
      cursor: { block_number: lastCursor.block_number, index: lastCursor.index }, last: lastVerified, count, rounds, pendingFinality: result.pendingFinality };
  }
  if (result.status === 'partial' && (count >= ERC20_MAX_TOTAL || rounds >= ERC20_MAX_ROUNDS)) result.reason = '누적 조회 한도에 도달했어요. 확인한 결과를 저장하고, 남은 기간은 나누어 조회해 주세요.';
  if (!continuable) result.reason = `${result.reason ?? invalid} 순회 순서를 확인할 수 없어 이어 조회는 중단했어요. 현재 자료를 저장하고 같은 기간을 새로 조회해 주세요.`;
  return result;
}
