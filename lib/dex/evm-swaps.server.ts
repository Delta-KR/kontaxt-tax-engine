import 'server-only';
import { z } from 'zod';
import { EVM_DEX_NETWORKS, EVM_V3_DEPLOYMENTS, EVM_V3_PROTOCOLS, ERC20_TRANSFER_TOPIC, SLIPSTREAM_READ_SELECTORS, V3_READ_SELECTORS } from './evm-deployments';
import { EVM_SWAPS_LIMITS as LIMITS, evmSwapsDateRange, evmSwapsRequestSchema, evmSwapsResultSchema, formatSignedSwapAmount, type EvmPoolSwap, type EvmSwapIssue, type EvmSwapTransaction, type EvmSwapsRequest, type EvmSwapsResult, type EvmWalletTransfer } from './evm-swaps';
import { formatHoldingAmount } from '../wallet/holdings';

type ErrorCode = EvmSwapIssue | 'invalid-request' | 'owner-mismatch' | 'wrong-chain' | 'snapshot-unavailable' | 'snapshot-changed' | 'aborted';
const messages: Record<ErrorCode, string> = {
  'invalid-request': '지갑 주소·네트워크·기간을 다시 확인해 주세요. 최근 완료된 한국 시간 날짜 중 최대 31일을 조회할 수 있어요.',
  'owner-mismatch': '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  'wrong-chain': '제공처의 네트워크가 선택한 네트워크와 달라 조회를 멈췄어요.',
  'snapshot-unavailable': '최근 확정 블록을 확인하지 못했어요. 잠시 후 다시 조회해 주세요.',
  'snapshot-changed': '조회 중 기준 블록을 다시 확인하지 못했어요. 같은 기간을 다시 조회해 주세요.',
  'aborted': '교환 활동 조회를 중단했어요.',
  'invalid-response': '제공처의 거래 기록이 일치하지 않아 이 기록을 확인하지 못했어요.',
  'provider-unavailable': '거래 제공처에 연결하지 못했어요. 잠시 후 다시 조회해 주세요.',
  'historical-state-unavailable': '제공처에서 이 과거 블록의 풀 정보를 조회할 수 없어 교환 기록을 검증하지 못했어요.',
  'rate-limit': '거래 제공처의 조회 한도에 도달했어요. 잠시 후 다시 조회해 주세요.',
  'time-limit': '조회 시간이 길어져 일부 거래를 확인하지 못했어요.',
  'byte-limit': '응답이 커서 일부 거래를 확인하지 못했어요.',
  'request-limit': '한 번에 확인할 수 있는 조회 횟수에 도달했어요.',
  'unregistered-pool': '공식 팩토리에 등록된 풀로 확인되지 않았어요.',
  'pool-limit': '이번 조회에서 확인할 수 있는 풀 수를 넘었어요.',
  'invalid-swap-log': '풀의 교환 기록 형식을 확인하지 못했어요.',
  'metadata-unavailable': '토큰의 소수점 정보를 확인하지 못했어요.',
};
export class EvmSwapsReadError extends Error {
  constructor(readonly code: ErrorCode) { super(messages[code]); this.name = 'EvmSwapsReadError'; }
}
export interface EvmSwapsDependencies {
  expectedOwnerId: string; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal;
  /** Every logical RPC call is charged separately, even when sent in a batch. Index discovery costs one call. */
  requestBudget?: (network: EvmSwapsRequest['network']) => Promise<{ ok: boolean }>;
}
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase());
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => value.toLowerCase());
const quantity = z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/).transform((value) => value.toLowerCase());
const word = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase());
const headerSchema = z.object({ number: quantity, hash, timestamp: quantity, transactions: z.array(hash).max(8192) });
type Header = z.infer<typeof headerSchema>;
const logSchema = z.object({ address, topics: z.array(hash).max(4), data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).max(131074).transform((value) => value.toLowerCase()), logIndex: quantity, transactionHash: hash, blockHash: hash, blockNumber: quantity, transactionIndex: quantity, removed: z.literal(false).optional() });
type Log = z.infer<typeof logSchema>;
const txSchema = z.object({ hash, blockHash: hash, blockNumber: quantity, transactionIndex: quantity, from: address, to: address.nullable(), value: quantity, gas: quantity, type: quantity });
const receiptSchema = z.object({ transactionHash: hash, blockHash: hash, blockNumber: quantity, transactionIndex: quantity, from: address, to: address.nullable(), status: z.enum(['0x0', '0x1']), gasUsed: quantity, effectiveGasPrice: quantity, logs: z.array(logSchema).max(256), l1Fee: z.unknown().optional(), blobGasUsed: z.unknown().optional(), blobGasPrice: z.unknown().optional() });
const candidateSchema = z.object({ hash, block_number: z.number().int().nonnegative().safe(), position: z.number().int().nonnegative().safe(), timestamp: z.string().datetime(), from: z.object({ hash: address }) });
type Candidate = z.infer<typeof candidateSchema>;
type RpcCall = { method: 'eth_chainId' | 'eth_getBlockByNumber' | 'eth_getTransactionByHash' | 'eth_getTransactionReceipt' | 'eth_call'; params: unknown[] };
type Outcome = { ok: true; value: unknown } | { ok: false; issue: EvmSwapIssue };
type Verified = { transaction: EvmSwapTransaction; logs: Log[]; header: Header };
type Pool = { token0: string; token1: string; factory: string; fee: number | null; tickSpacing: number | null };
function failure(error: unknown): EvmSwapIssue {
  return error instanceof EvmSwapsReadError && ['invalid-response', 'historical-state-unavailable', 'rate-limit', 'time-limit', 'byte-limit', 'request-limit', 'unregistered-pool', 'pool-limit', 'invalid-swap-log', 'metadata-unavailable'].includes(error.code) ? error.code as EvmSwapIssue : 'provider-unavailable';
}
function required(outcome: Outcome): unknown { if (!outcome.ok) throw new EvmSwapsReadError(outcome.issue); return outcome.value; }
function uint(value: string): string { return BigInt(value).toString(); }
function addressWord(value: unknown): string {
  const parsed = word.safeParse(value);
  if (!parsed.success || !/^0x0{24}/.test(parsed.data)) throw new EvmSwapsReadError('invalid-response');
  return `0x${parsed.data.slice(-40)}`;
}
function signed(value: string, bits = 256): bigint {
  const n = BigInt(`0x${value}`); const signedValue = n >= 2n ** 255n ? n - 2n ** 256n : n;
  if (signedValue < -(2n ** BigInt(bits - 1)) || signedValue >= 2n ** BigInt(bits - 1)) throw new EvmSwapsReadError('invalid-swap-log');
  return signedValue;
}
function rawLog(log: Log) { return { address: log.address, topics: log.topics, data: log.data, logIndex: uint(log.logIndex) }; }

/** Evidence only: a pool delta is never treated as the wallet's buy/sell quantity or fee. */
export async function readEvmSwaps(rawRequest: unknown, deps: EvmSwapsDependencies): Promise<EvmSwapsResult> {
  const parsed = evmSwapsRequestSchema.safeParse(rawRequest);
  if (!parsed.success) throw new EvmSwapsReadError('invalid-request');
  const scope = parsed.data;
  if (!z.string().guid().safeParse(deps.expectedOwnerId).success || scope.ownerId !== deps.expectedOwnerId) throw new EvmSwapsReadError('owner-mismatch');
  const now = deps.now ?? Date.now; const started = now(); const deadline = started + LIMITS.maxDurationMs;
  const range = evmSwapsDateRange(scope, started);
  if (!range) throw new EvmSwapsReadError('invalid-request');
  const network = EVM_DEX_NETWORKS[scope.network]; const selectedDeployment = EVM_V3_DEPLOYMENTS[scope.network][scope.protocol];
  if (!selectedDeployment) throw new EvmSwapsReadError('invalid-request');
  const deployment = selectedDeployment;
  const abi = EVM_V3_PROTOCOLS[scope.protocol];
  const fetcher = deps.fetch ?? fetch;
  let rpcCalls = 0; let httpRequests = 0; let responseBytes = 0; let sequence = 0; let stopped: EvmSwapIssue | null = null;
  const active = () => { if (deps.signal?.aborted) throw new EvmSwapsReadError('aborted'); if (now() >= deadline) throw new EvmSwapsReadError('time-limit'); };
  const canSpend = (count: number) => rpcCalls + count <= LIMITS.maxRpcCalls - 6;
  async function http(url: string, body?: string, final = false, charges = 1): Promise<unknown> {
    active();
    if (!final && (stopped || now() >= deadline - 6_000)) throw new EvmSwapsReadError(stopped ?? 'time-limit');
    if (++httpRequests > 41) throw new EvmSwapsReadError('request-limit');
    const ceiling = final ? LIMITS.maxTotalBytes : LIMITS.maxTotalBytes - LIMITS.maxResponseBytes;
    if (responseBytes >= ceiling) throw new EvmSwapsReadError('byte-limit');
    const controller = new AbortController(); const cancel = () => controller.abort(new EvmSwapsReadError('aborted'));
    deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new EvmSwapsReadError('time-limit')), Math.max(1, Math.min(6_000, (final ? deadline : deadline - 6_000) - now())));
    let rejectAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', rejectAbort, { once: true }); });
    try {
      return await Promise.race([aborted, (async () => {
        for (let i = 0; i < charges; i++) {
          controller.signal.throwIfAborted();
          if (deps.requestBudget && !(await deps.requestBudget(scope.network)).ok) throw new EvmSwapsReadError('rate-limit');
        }
        controller.signal.throwIfAborted();
        const response = await fetcher(url, { method: body ? 'POST' : 'GET', headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body } : {}), redirect: 'error', cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted || !response.ok || response.redirected) {
          await response.body?.cancel().catch(() => {}); controller.signal.throwIfAborted();
          throw new EvmSwapsReadError(response.status === 429 ? 'rate-limit' : 'provider-unavailable');
        }
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > LIMITS.maxResponseBytes)) { await response.body?.cancel().catch(() => {}); throw new EvmSwapsReadError('byte-limit'); }
        const reader = response.body?.getReader(); if (!reader) throw new EvmSwapsReadError('invalid-response');
        const cancelReader = () => { void reader.cancel().catch(() => {}); }; controller.signal.addEventListener('abort', cancelReader, { once: true });
        let bytes = 0; let text = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
          while (true) {
            const chunk = await reader.read(); controller.signal.throwIfAborted(); if (chunk.done) break;
            bytes += chunk.value.byteLength; responseBytes += chunk.value.byteLength;
            if (bytes > LIMITS.maxResponseBytes || responseBytes > ceiling) throw new EvmSwapsReadError('byte-limit');
            text += decoder.decode(chunk.value, { stream: true });
          }
          return JSON.parse(text + decoder.decode()) as unknown;
        } catch (error) { if (error instanceof EvmSwapsReadError) throw error; throw new EvmSwapsReadError('invalid-response'); }
        finally { controller.signal.removeEventListener('abort', cancelReader); await reader.cancel().catch(() => {}); }
      })()]);
    } catch (error) {
      if (deps.signal?.aborted) throw new EvmSwapsReadError('aborted');
      const safe = error instanceof EvmSwapsReadError ? error : new EvmSwapsReadError('provider-unavailable');
      if (['rate-limit', 'byte-limit', 'request-limit'].includes(safe.code)) stopped = safe.code as EvmSwapIssue;
      throw safe;
    } finally { clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort); }
  }
  async function rpc(calls: RpcCall[], final = false): Promise<Outcome[]> {
    if (rpcCalls + calls.length > (final ? LIMITS.maxRpcCalls : LIMITS.maxRpcCalls - 6)) throw new EvmSwapsReadError('request-limit');
    rpcCalls += calls.length;
    const batch = calls.map((call) => ({ jsonrpc: '2.0', id: ++sequence, ...call }));
    const raw = await http(network.rpcUrl, JSON.stringify(batch), final, calls.length);
    if (!Array.isArray(raw) || raw.length !== batch.length) throw new EvmSwapsReadError('invalid-response');
    const replies = new Map<number, Outcome>();
    for (const item of raw) {
      if (!item || typeof item !== 'object' || item.jsonrpc !== '2.0' || !batch.some((call) => call.id === item.id) || replies.has(item.id)
        || Object.hasOwn(item, 'result') === Object.hasOwn(item, 'error')) throw new EvmSwapsReadError('invalid-response');
      // Classify known provider limits; never copy provider error text into evidence.
      const archiveUnavailable = item.error?.code === -32000 && typeof item.error?.message === 'string'
        && /historical state .*not available|missing trie node/i.test(item.error.message);
      const baseRateLimit = scope.network === 'base' && item.error?.code === -32016 && item.error?.message === 'over rate limit';
      if (baseRateLimit) stopped = 'rate-limit';
      replies.set(item.id, Object.hasOwn(item, 'result') ? { ok: true, value: item.result } : { ok: false, issue: baseRateLimit ? 'rate-limit' : archiveUnavailable ? 'historical-state-unavailable' : 'provider-unavailable' });
    }
    return batch.map((call) => replies.get(call.id)!);
  }
  const initial = await rpc([{ method: 'eth_chainId', params: [] }, { method: 'eth_getBlockByNumber', params: ['finalized', false] }]);
  const chain = quantity.safeParse(required(initial[0]));
  if (!chain.success || BigInt(chain.data) !== BigInt(network.chainId)) throw new EvmSwapsReadError('wrong-chain');
  const anchor = headerSchema.safeParse(required(initial[1]));
  if (!anchor.success || BigInt(anchor.data.timestamp) > 8_640_000_000_000n) throw new EvmSwapsReadError('snapshot-unavailable');
  const anchorTime = Number(BigInt(anchor.data.timestamp)) * 1000;
  if (anchorTime > now() + 30_000 || anchorTime < now() - 3_600_000) throw new EvmSwapsReadError('snapshot-unavailable');
  const coverage: EvmSwapsResult['coverage'] = { basis: 'latest-outgoing-page-local-date-filter', completeness: 'unverified', atomicity: 'per-transaction-not-atomic', pageItems: 0, matchingCandidates: 0, selectedCount: 0, outsideWindow: 0, skippedItems: 0, hasMore: null, failedCount: 0, noSwapCount: 0, verifiedSwapCount: 0, reasons: [] };
  const reasons = new Set<EvmSwapIssue>(); let candidates: Candidate[] = [];
  try {
    const page = z.object({ items: z.array(z.unknown()).max(50), next_page_params: z.record(z.string(), z.unknown()).nullable() }).safeParse(await http(`${network.indexerUrl}/api/v2/addresses/${scope.address}/transactions?filter=from`));
    if (!page.success) throw new EvmSwapsReadError('invalid-response');
    coverage.pageItems = page.data.items.length; coverage.hasMore = page.data.next_page_params !== null;
    const seen = new Set<string>();
    for (const item of page.data.items) {
      const parsedCandidate = candidateSchema.safeParse(item);
      if (!parsedCandidate.success || parsedCandidate.data.from.hash !== scope.address || seen.has(parsedCandidate.data.hash)) { coverage.skippedItems++; continue; }
      const candidate = parsedCandidate.data; seen.add(candidate.hash);
      if (Date.parse(candidate.timestamp) < range.start || Date.parse(candidate.timestamp) >= range.end) { coverage.outsideWindow++; continue; }
      candidates.push(candidate);
    }
    candidates.sort((a, b) => b.block_number - a.block_number || b.position - a.position);
    coverage.matchingCandidates = candidates.length; candidates = candidates.slice(0, LIMITS.maxTransactions); coverage.selectedCount = candidates.length;
  } catch (error) { reasons.add(failure(error)); }
  const unverifiedCandidates: EvmSwapsResult['unverifiedCandidates'] = [];
  const verified: Verified[] = []; const headers = new Map<string, Header>();
  for (const candidate of candidates) {
    try {
      const responses = await rpc([{ method: 'eth_getTransactionByHash', params: [candidate.hash] }, { method: 'eth_getTransactionReceipt', params: [candidate.hash] }]);
      const transaction = txSchema.safeParse(required(responses[0])); const receipt = receiptSchema.safeParse(required(responses[1]));
      if (!transaction.success || !receipt.success) throw new EvmSwapsReadError('invalid-response');
      const tx = transaction.data; const rc = receipt.data;
      let block = headers.get(tx.blockNumber);
      if (!block) { const parsedBlock = headerSchema.safeParse(required((await rpc([{ method: 'eth_getBlockByNumber', params: [tx.blockNumber, false] }]))[0])); if (!parsedBlock.success) throw new EvmSwapsReadError('invalid-response'); block = parsedBlock.data; }
      const timestamp = BigInt(block.timestamp); const index = BigInt(tx.transactionIndex);
      if (tx.hash !== candidate.hash || rc.transactionHash !== tx.hash || tx.from !== scope.address || rc.from !== tx.from || rc.to !== tx.to
        || tx.blockHash !== block.hash || rc.blockHash !== block.hash || tx.blockNumber !== block.number || rc.blockNumber !== block.number
        || BigInt(block.number) !== BigInt(candidate.block_number) || BigInt(block.number) > BigInt(anchor.data.number)
        || (block.number === anchor.data.number && block.hash !== anchor.data.hash)
        || tx.transactionIndex !== rc.transactionIndex || index !== BigInt(candidate.position) || index > BigInt(Number.MAX_SAFE_INTEGER)
        || block.transactions[Number(index)] !== tx.hash || timestamp > 8_640_000_000_000n
        || Number(timestamp) * 1000 !== Date.parse(candidate.timestamp) || Number(timestamp) * 1000 < range.start || Number(timestamp) * 1000 >= range.end
        || BigInt(rc.gasUsed) > BigInt(tx.gas) || new Set(rc.logs.map((log) => log.logIndex)).size !== rc.logs.length
        || (rc.status === '0x0' && rc.logs.length > 0)) throw new EvmSwapsReadError('invalid-response');
      for (const log of rc.logs) if (log.transactionHash !== tx.hash || log.blockHash !== block.hash || log.blockNumber !== block.number || log.transactionIndex !== tx.transactionIndex) throw new EvmSwapsReadError('invalid-response');
      const executionFee = BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice);
      if (executionFee >= 2n ** 256n) throw new EvmSwapsReadError('invalid-response');
      const l1 = quantity.safeParse(rc.l1Fee); const blobUsed = quantity.safeParse(rc.blobGasUsed); const blobPrice = quantity.safeParse(rc.blobGasPrice);
      const blobFee = blobUsed.success && blobPrice.success ? BigInt(blobUsed.data) * BigInt(blobPrice.data) : null;
      headers.set(block.number, block);
      verified.push({ header: block, logs: rc.logs, transaction: {
        hash: tx.hash, blockNumber: uint(block.number), blockHash: block.hash, transactionIndex: uint(tx.transactionIndex), timestamp: new Date(Number(timestamp) * 1000).toISOString(), from: tx.from, to: tx.to,
        executionStatus: rc.status === '0x1' ? 'success' : 'failed', swapStatus: 'no-v3-swap', poolSwaps: [], walletTransfers: [], unverifiedSwapLogs: [], transferCoverage: 'receipt-erc20-logs', walletLegAlignment: 'not-attributed-to-pools',
        feeComponents: { gasUsed: uint(rc.gasUsed), effectiveGasPriceWei: uint(rc.effectiveGasPrice), executionFeeWei: executionFee.toString(), l1FeeWei: l1.success ? uint(l1.data) : null, blobFeeWei: blobFee !== null && blobFee < 2n ** 256n ? blobFee.toString() : null, totalFeeWei: null, basis: 'receipt-components-only' },
        raw: { transactionValueHex: tx.value, gasUsedHex: rc.gasUsed, effectiveGasPriceHex: rc.effectiveGasPrice },
      } });
    } catch (error) { const reason = failure(error); unverifiedCandidates.push({ hash: candidate.hash, reason }); reasons.add(reason); }
  }
  let poolChecks = 0; const pools = new Map<string, Pool | EvmSwapIssue>();
  const metadata = new Map<string, number | null>();
  function call(to: string, data: string, blockHash: string): RpcCall { return { method: 'eth_call', params: [{ to, data, gas: '0x30d40' }, { blockHash, requireCanonical: true }] }; }
  async function poolAt(pool: string, blockHash: string): Promise<Pool> {
    const key = `${blockHash}:${pool}`; const cached = pools.get(key);
    if (cached !== undefined) { if (typeof cached === 'string') throw new EvmSwapsReadError(cached); return cached; }
    try {
      if (poolChecks >= LIMITS.maxPoolChecks) throw new EvmSwapsReadError('pool-limit');
      const slipstream = scope.protocol === 'aerodrome-slipstream';
      if (!canSpend(slipstream ? 5 : 4)) throw new EvmSwapsReadError('request-limit');
      poolChecks++;
      const lookups = [call(pool, V3_READ_SELECTORS.token0, blockHash), call(pool, V3_READ_SELECTORS.token1, blockHash), call(pool, slipstream ? SLIPSTREAM_READ_SELECTORS.tickSpacing : V3_READ_SELECTORS.fee, blockHash)];
      const values = await rpc(lookups);
      const token0 = addressWord(required(values[0])); const token1 = addressWord(required(values[1])); const keyWord = word.safeParse(required(values[2]));
      if (token0 >= token1 || /^0x0{40}$/.test(token0) || !keyWord.success) throw new EvmSwapsReadError('unregistered-pool');
      const keyValue = BigInt(keyWord.data);
      if (slipstream ? keyValue < 1n || keyValue >= 16_384n : keyValue >= 2n ** 24n) throw new EvmSwapsReadError('unregistered-pool');
      // A pool's factory() is untrusted until its address matches our official deployment allowlist.
      // Keep the optional factory query separate so metadata batches contain at most three calls.
      const factory = slipstream ? addressWord(required((await rpc([call(pool, SLIPSTREAM_READ_SELECTORS.factory, blockHash)]))[0])) : deployment.factory;
      if (!factory || !(deployment.factories as readonly string[]).includes(factory)) throw new EvmSwapsReadError('unregistered-pool');
      const query = (slipstream ? SLIPSTREAM_READ_SELECTORS.getPool : V3_READ_SELECTORS.getPool) + token0.slice(2).padStart(64, '0') + token1.slice(2).padStart(64, '0') + keyWord.data.slice(2);
      if (addressWord(required((await rpc([call(factory, query, blockHash)]))[0])) !== pool) throw new EvmSwapsReadError('unregistered-pool');
      // Slipstream's fee is dynamic: end-of-block fee() cannot establish the fee used by this swap.
      const result = { token0, token1, factory, fee: slipstream ? null : Number(keyValue), tickSpacing: slipstream ? Number(keyValue) : null }; pools.set(key, result); return result;
    } catch (error) { pools.set(key, failure(error)); throw error; }
  }
  for (const entry of verified) {
    const tx = entry.transaction;
    for (const log of entry.logs) {
      if (log.topics[0] === ERC20_TRANSFER_TOPIC && log.topics.length === 3) {
        try {
          const from = addressWord(log.topics[1]); const to = addressWord(log.topics[2]);
          if (from !== scope.address && to !== scope.address) continue;
          if (!word.safeParse(log.data).success || tx.walletTransfers.length >= 100) throw new EvmSwapsReadError('invalid-response');
          tx.walletTransfers.push({ sourceId: `${network.chainId}:${tx.hash}:transfer:${uint(log.logIndex)}`, logIndex: uint(log.logIndex), token: log.address, from, to, direction: from === scope.address ? (to === scope.address ? 'self' : 'out') : 'in', rawAmount: uint(log.data), decimals: null, amount: null, attribution: 'not-attributed-to-pools', raw: rawLog(log) });
        } catch { tx.transferCoverage = 'partial-invalid-logs'; }
      }
      if (log.topics[0] !== abi.swapTopic) continue;
      try {
        if (log.topics.length !== 3 || log.data.length !== 2 + abi.swapDataWords * 64 || tx.poolSwaps.length >= 30) throw new EvmSwapsReadError('invalid-swap-log');
        const sender = addressWord(log.topics[1]); const recipient = addressWord(log.topics[2]); const words = log.data.slice(2).match(/.{64}/g)!;
        const amount0 = signed(words[0]); const amount1 = signed(words[1]); const price = BigInt(`0x${words[2]}`); const liquidity = BigInt(`0x${words[3]}`); const tick = signed(words[4], 24);
        if (price >= 2n ** 160n || liquidity >= 2n ** 128n) throw new EvmSwapsReadError('invalid-swap-log');
        let protocolFees: EvmPoolSwap['protocolFees'] = null;
        if (scope.protocol === 'pancakeswap-v3') {
          const token0 = BigInt(`0x${words[5]}`); const token1 = BigInt(`0x${words[6]}`);
          if (token0 >= 2n ** 128n || token1 >= 2n ** 128n) throw new EvmSwapsReadError('invalid-swap-log');
          // These event fields belong to the pool swap. They are already within pool accounting;
          // never add them to wallet transfers or the transaction's gas components.
          protocolFees = { token0Raw: token0.toString(), token1Raw: token1.toString(), amountsRepresent: 'pool-protocol-fees', walletAllocation: 'not-attributed' };
        }
        const pool = await poolAt(log.address, tx.blockHash);
        tx.poolSwaps.push({ sourceId: `${network.chainId}:${tx.hash}:swap:${uint(log.logIndex)}`, protocol: scope.protocol, logIndex: uint(log.logIndex), pool: log.address, factory: pool.factory, token0: pool.token0, token1: pool.token1, feePips: pool.fee, tickSpacing: pool.tickSpacing, sender, recipient, amount0Raw: amount0.toString(), amount1Raw: amount1.toString(), decimals0: null, decimals1: null, amount0: null, amount1: null, sqrtPriceX96: price.toString(), liquidity: liquidity.toString(), tick: Number(tick), protocolFees, basis: 'factory-registered-pool-log', amountsRepresent: 'pool-balance-deltas', raw: rawLog(log) });
      } catch (error) { const reason = failure(error); tx.unverifiedSwapLogs.push({ logIndex: uint(log.logIndex), pool: log.address, reason }); reasons.add(reason); }
    }
    tx.swapStatus = tx.unverifiedSwapLogs.length ? 'unverified' : tx.poolSwaps.length ? 'verified-pools' : 'no-v3-swap';
  }
  // Metadata is optional and uses only the budget remaining after transaction/pool verification.
  for (const { transaction: tx } of verified) {
    const tokens = new Set(tx.poolSwaps.flatMap((swap) => [swap.token0, swap.token1]));
    for (const token of tokens) {
      const key = `${tx.blockHash}:${token}`;
      if (metadata.has(key)) continue;
      let precision: number | null = null;
      if (canSpend(1)) {
        try { const value = word.safeParse(required((await rpc([call(token, V3_READ_SELECTORS.decimals, tx.blockHash)]))[0])); if (value.success && BigInt(value.data) <= 255n) precision = Number(BigInt(value.data)); }
        catch (error) { reasons.add(failure(error)); }
      }
      if (precision === null) reasons.add('metadata-unavailable'); metadata.set(key, precision);
    }
    for (const swap of tx.poolSwaps) {
      swap.decimals0 = metadata.get(`${tx.blockHash}:${swap.token0}`) ?? null; swap.decimals1 = metadata.get(`${tx.blockHash}:${swap.token1}`) ?? null;
      swap.amount0 = swap.decimals0 === null ? null : formatSignedSwapAmount(swap.amount0Raw, swap.decimals0);
      swap.amount1 = swap.decimals1 === null ? null : formatSignedSwapAmount(swap.amount1Raw, swap.decimals1);
    }
    for (const leg of tx.walletTransfers) { leg.decimals = metadata.get(`${tx.blockHash}:${leg.token}`) ?? null; leg.amount = leg.decimals === null ? null : formatHoldingAmount(leg.rawAmount, leg.decimals); }
  }
  active();
  const checked = new Map(headers); checked.set(anchor.data.number, anchor.data);
  try {
    const entries = [...checked.values()];
    // All receipt blocks and the finalized anchor are checked again after all calls.
    const final = await rpc(entries.map((block) => ({ method: 'eth_getBlockByNumber', params: [block.number, false] })), true);
    for (let i = 0; i < entries.length; i++) {
      const block = headerSchema.safeParse(required(final[i]));
      if (!block.success || block.data.number !== entries[i].number || block.data.hash !== entries[i].hash || block.data.timestamp !== entries[i].timestamp) throw new EvmSwapsReadError('snapshot-changed');
    }
  } catch (error) { if (deps.signal?.aborted) throw new EvmSwapsReadError('aborted'); if (error instanceof EvmSwapsReadError && ['byte-limit', 'rate-limit', 'request-limit', 'time-limit'].includes(error.code)) throw error; throw new EvmSwapsReadError('snapshot-changed'); }
  active();
  if (now() - anchorTime > 3_600_000) throw new EvmSwapsReadError('snapshot-unavailable');
  const transactions = verified.map((entry) => entry.transaction);
  coverage.failedCount = transactions.filter((tx) => tx.executionStatus === 'failed').length;
  coverage.noSwapCount = transactions.filter((tx) => tx.executionStatus === 'success' && tx.swapStatus === 'no-v3-swap').length;
  coverage.verifiedSwapCount = transactions.filter((tx) => tx.poolSwaps.length > 0).length; coverage.reasons = [...reasons];
  const result = evmSwapsResultSchema.parse({ version: '2026-09-10.2', ownerId: scope.ownerId, scope, requestedAt: new Date(started).toISOString(), fetchedAt: new Date(now()).toISOString(), status: 'partial', ownership: 'not-verified', valuation: null, taxImport: false,
    source: { rpcUrl: network.rpcUrl, indexerUrl: network.indexerUrl, factory: deployment.factory, factories: [...deployment.factories], deploymentSource: deployment.source, independentVerification: false },
    snapshot: { number: uint(anchor.data.number), hash: anchor.data.hash, timestamp: new Date(anchorTime).toISOString(), basis: 'rpc-finalized', hashRechecked: true },
    coverage, transactions, unverifiedCandidates, stats: { rpcCalls, httpRequests, responseBytes, durationMs: Math.max(0, now() - started) },
  });
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > LIMITS.maxTotalBytes) throw new EvmSwapsReadError('byte-limit');
  return result;
}
