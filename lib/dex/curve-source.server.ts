import 'server-only';
import { z } from 'zod';
import { EVM_DEX_NETWORKS, ERC20_TRANSFER_TOPIC } from './evm-deployments';
import { formatHoldingAmount } from '../wallet/holdings';
import { CURVE_SOURCE_LIMITS as LIMITS, CURVE_SOURCE_DEPLOYMENTS, CURVE_SOURCE_DEPLOYMENT_URL, CURVE_SOURCE_ABI_URL, CURVE_SOURCE_SELECTORS as SELECTORS, CURVE_EXCHANGE_TOPIC, curveSourceRequestSchema, curveSourceResultSchema, type CurveSourceRequest, type CurveSourceResult, type CurveSourceIssue, type CurveSourceTransaction, type CurvePoolEvidence, type CurveWalletTransfer } from './curve-source';

type ErrorCode = CurveSourceIssue | 'invalid-request' | 'owner-mismatch' | 'wrong-chain' | 'snapshot-unavailable' | 'snapshot-changed' | 'aborted';
const messages: Record<ErrorCode, string> = {
  'invalid-request': '지갑 주소·네트워크·거래 해시를 확인해 주세요. 서로 다른 거래 해시를 최대 3개 입력할 수 있어요.',
  'owner-mismatch': '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  'wrong-chain': '제공처의 네트워크가 선택한 네트워크와 달라 조회를 멈췄어요.',
  'snapshot-unavailable': '최근 확정 블록을 확인하지 못했어요. 잠시 후 다시 조회해 주세요.',
  'snapshot-changed': '조회 중 기준 블록을 다시 확인하지 못했어요. 같은 거래 해시로 다시 조회해 주세요.',
  'aborted': '교환 활동 조회를 중단했어요.',
  'invalid-response': '제공처의 거래 기록이 일치하지 않아 이 기록을 확인하지 못했어요.',
  'provider-unavailable': '거래 제공처에 연결하지 못했어요. 잠시 후 다시 조회해 주세요.',
  'historical-state-unavailable': '제공처에서 이 과거 블록의 풀 정보를 조회할 수 없어 교환 기록을 검증하지 못했어요.',
  'rate-limit': '거래 제공처의 조회 한도에 도달했어요. 잠시 후 다시 조회해 주세요.',
  'time-limit': '조회 시간이 길어져 일부 거래를 확인하지 못했어요.',
  'byte-limit': '응답이 커서 일부 거래를 확인하지 못했어요.',
  'request-limit': '한 번에 확인할 수 있는 조회 횟수에 도달했어요.',
  'unregistered-pool': '공식 팩토리에 등록된 풀로 확인되지 않았어요.',
  'unsupported-pool': '이 풀의 구현이나 토큰 유형은 아직 검증 대상에 포함되지 않아요.',
  'pool-limit': '이번 조회에서 확인할 수 있는 풀 수를 넘었어요.',
  'invalid-exchange-log': '풀의 교환 기록 형식을 확인하지 못했어요.',
  'metadata-unavailable': '토큰의 소수점 정보를 확인하지 못했어요.',
  'address-not-observed': '이 거래에서 입력한 지갑의 발신이나 토큰 이동을 확인하지 못했어요.',
};
export class CurveSourceReadError extends Error { constructor(readonly code: ErrorCode) { super(messages[code]); this.name = 'CurveSourceReadError'; } }
export interface CurveSourceDependencies {
  expectedOwnerId: string; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal;
  requestBudget?: (network: CurveSourceRequest['network']) => Promise<{ ok: boolean }>;
}
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase());
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => value.toLowerCase());
const quantity = z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/).transform((value) => value.toLowerCase());
const word = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase());
const headerSchema = z.object({ number: quantity, hash, timestamp: quantity, transactions: z.array(hash).max(8192) });
type Header = z.infer<typeof headerSchema>;
const logSchema = z.object({ address, topics: z.array(hash).max(4), data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).max(131074).transform((value) => value.toLowerCase()), logIndex: quantity, transactionHash: hash, blockHash: hash, blockNumber: quantity, transactionIndex: quantity, removed: z.literal(false).optional() });
type Log = z.infer<typeof logSchema>;
const txSchema = z.object({ hash, blockHash: hash, blockNumber: quantity, transactionIndex: quantity, from: address, to: address.nullable(), value: quantity, gas: quantity });
const receiptSchema = z.object({ transactionHash: hash, blockHash: hash, blockNumber: quantity, transactionIndex: quantity, from: address, to: address.nullable(), status: z.enum(['0x0', '0x1']), gasUsed: quantity, effectiveGasPrice: quantity, logs: z.array(logSchema).max(256), l1Fee: z.unknown().optional(), blobGasUsed: z.unknown().optional(), blobGasPrice: z.unknown().optional() });
type RpcCall = { method: 'eth_chainId' | 'eth_getBlockByNumber' | 'eth_getTransactionByHash' | 'eth_getTransactionReceipt' | 'eth_call'; params: unknown[] };
type Outcome = { ok: true; value: unknown } | { ok: false; issue: CurveSourceIssue };
type Verified = { transaction: CurveSourceTransaction; logs: Log[] };
function failure(error: unknown): CurveSourceIssue {
  return error instanceof CurveSourceReadError && !['invalid-request', 'owner-mismatch', 'wrong-chain', 'snapshot-unavailable', 'snapshot-changed', 'aborted'].includes(error.code) ? error.code as CurveSourceIssue : 'provider-unavailable';
}
function required(outcome: Outcome): unknown { if (!outcome.ok) throw new CurveSourceReadError(outcome.issue); return outcome.value; }
function uint(value: string): string { return BigInt(value).toString(); }
function addressWord(value: unknown): string {
  const parsed = word.safeParse(value);
  if (!parsed.success || !/^0x0{24}/.test(parsed.data)) throw new CurveSourceReadError('invalid-response');
  return `0x${parsed.data.slice(-40)}`;
}
function dynamicWords(value: unknown, count: number): { raw: string; words: string[] } {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]*$/.test(value) || value.length !== 2 + (count + 2) * 64) throw new CurveSourceReadError('invalid-response');
  const words = value.slice(2).toLowerCase().match(/.{64}/g)!;
  if (BigInt(`0x${words[0]}`) !== 32n || BigInt(`0x${words[1]}`) !== BigInt(count)) throw new CurveSourceReadError('invalid-response');
  return { raw: value.toLowerCase(), words: words.slice(2).map((value) => `0x${value}`) };
}
function rawLog(log: Log) { return { address: log.address, topics: log.topics, data: log.data, logIndex: uint(log.logIndex) }; }

/** Explicit hashes only. Pool events and wallet transfers are independent evidence, never tax transactions. */
export async function readCurveSource(rawRequest: unknown, deps: CurveSourceDependencies): Promise<CurveSourceResult> {
  const parsed = curveSourceRequestSchema.safeParse(rawRequest);
  if (!parsed.success) throw new CurveSourceReadError('invalid-request');
  const scope = parsed.data;
  if (!z.string().guid().safeParse(deps.expectedOwnerId).success || scope.ownerId !== deps.expectedOwnerId) throw new CurveSourceReadError('owner-mismatch');
  const now = deps.now ?? Date.now; const started = now(); const deadline = started + LIMITS.maxDurationMs;
  const network = EVM_DEX_NETWORKS[scope.network]; const deployment = CURVE_SOURCE_DEPLOYMENTS[scope.network];
  const fetcher = deps.fetch ?? fetch;
  let rpcCalls = 0; let httpRequests = 0; let responseBytes = 0; let sequence = 0; let stopped: CurveSourceIssue | null = null;
  const active = () => { if (deps.signal?.aborted) throw new CurveSourceReadError('aborted'); if (now() >= deadline) throw new CurveSourceReadError('time-limit'); };
  const canSpend = (count: number) => rpcCalls + count <= LIMITS.maxRpcCalls - 4;
  async function http(url: string, body?: string, final = false, charges = 1): Promise<unknown> {
    active();
    if (!final && (stopped || now() >= deadline - 6_000)) throw new CurveSourceReadError(stopped ?? 'time-limit');
    if (++httpRequests > 40) throw new CurveSourceReadError('request-limit');
    const ceiling = final ? LIMITS.maxTotalBytes : LIMITS.maxTotalBytes - LIMITS.maxResponseBytes;
    if (responseBytes >= ceiling) throw new CurveSourceReadError('byte-limit');
    const controller = new AbortController(); const cancel = () => controller.abort(new CurveSourceReadError('aborted'));
    deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new CurveSourceReadError('time-limit')), Math.max(1, Math.min(6_000, (final ? deadline : deadline - 6_000) - now())));
    let rejectAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', rejectAbort, { once: true }); });
    try {
      return await Promise.race([aborted, (async () => {
        for (let i = 0; i < charges; i++) {
          controller.signal.throwIfAborted();
          if (deps.requestBudget && !(await deps.requestBudget(scope.network)).ok) throw new CurveSourceReadError('rate-limit');
        }
        controller.signal.throwIfAborted();
        const response = await fetcher(url, { method: body ? 'POST' : 'GET', headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body } : {}), redirect: 'error', cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted || !response.ok || response.redirected) {
          await response.body?.cancel().catch(() => {}); controller.signal.throwIfAborted();
          throw new CurveSourceReadError(response.status === 429 ? 'rate-limit' : 'provider-unavailable');
        }
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > LIMITS.maxResponseBytes)) { await response.body?.cancel().catch(() => {}); throw new CurveSourceReadError('byte-limit'); }
        const reader = response.body?.getReader(); if (!reader) throw new CurveSourceReadError('invalid-response');
        const cancelReader = () => { void reader.cancel().catch(() => {}); }; controller.signal.addEventListener('abort', cancelReader, { once: true });
        let bytes = 0; let text = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
          while (true) {
            const chunk = await reader.read(); controller.signal.throwIfAborted(); if (chunk.done) break;
            bytes += chunk.value.byteLength; responseBytes += chunk.value.byteLength;
            if (bytes > LIMITS.maxResponseBytes || responseBytes > ceiling) throw new CurveSourceReadError('byte-limit');
            text += decoder.decode(chunk.value, { stream: true });
          }
          return JSON.parse(text + decoder.decode()) as unknown;
        } catch (error) { if (error instanceof CurveSourceReadError) throw error; throw new CurveSourceReadError('invalid-response'); }
        finally { controller.signal.removeEventListener('abort', cancelReader); await reader.cancel().catch(() => {}); }
      })()]);
    } catch (error) {
      if (deps.signal?.aborted) throw new CurveSourceReadError('aborted');
      const safe = error instanceof CurveSourceReadError ? error : new CurveSourceReadError('provider-unavailable');
      if (['rate-limit', 'byte-limit', 'request-limit'].includes(safe.code)) stopped = safe.code as CurveSourceIssue;
      throw safe;
    } finally { clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort); }
  }
  async function rpc(calls: RpcCall[], final = false): Promise<Outcome[]> {
    if (rpcCalls + calls.length > (final ? LIMITS.maxRpcCalls : LIMITS.maxRpcCalls - 4)) throw new CurveSourceReadError('request-limit');
    rpcCalls += calls.length;
    const batch = calls.map((call) => ({ jsonrpc: '2.0', id: ++sequence, ...call }));
    const raw = await http(network.rpcUrl, JSON.stringify(batch), final, calls.length);
    if (!Array.isArray(raw) || raw.length !== batch.length) throw new CurveSourceReadError('invalid-response');
    const replies = new Map<number, Outcome>();
    for (const item of raw) {
      if (!item || typeof item !== 'object' || item.jsonrpc !== '2.0' || !batch.some((call) => call.id === item.id) || replies.has(item.id)
        || Object.hasOwn(item, 'result') === Object.hasOwn(item, 'error')) throw new CurveSourceReadError('invalid-response');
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
  if (!chain.success || BigInt(chain.data) !== BigInt(network.chainId)) throw new CurveSourceReadError('wrong-chain');
  const anchor = headerSchema.safeParse(required(initial[1]));
  if (!anchor.success || BigInt(anchor.data.timestamp) > 8_640_000_000_000n) throw new CurveSourceReadError('snapshot-unavailable');
  const anchorTime = Number(BigInt(anchor.data.timestamp)) * 1000;
  if (anchorTime > now() + 30_000 || anchorTime < now() - 3_600_000) throw new CurveSourceReadError('snapshot-unavailable');
  const reasons = new Set<CurveSourceIssue>(); const unverifiedTransactions: CurveSourceResult['unverifiedTransactions'] = [];
  const verified: Verified[] = []; const headers = new Map<string, Header>();
  for (const txHash of scope.transactionHashes) {
    try {
      const responses = await rpc([{ method: 'eth_getTransactionByHash', params: [txHash] }, { method: 'eth_getTransactionReceipt', params: [txHash] }]);
      const transaction = txSchema.safeParse(required(responses[0])); const receipt = receiptSchema.safeParse(required(responses[1]));
      if (!transaction.success || !receipt.success) throw new CurveSourceReadError('invalid-response');
      const tx = transaction.data; const rc = receipt.data;
      let block = headers.get(tx.blockNumber);
      if (!block) { const parsedBlock = headerSchema.safeParse(required((await rpc([{ method: 'eth_getBlockByNumber', params: [tx.blockNumber, false] }]))[0])); if (!parsedBlock.success) throw new CurveSourceReadError('invalid-response'); block = parsedBlock.data; }
      const timestamp = BigInt(block.timestamp); const index = BigInt(tx.transactionIndex);
      if (tx.hash !== txHash || rc.transactionHash !== tx.hash || rc.from !== tx.from || rc.to !== tx.to
        || tx.blockHash !== block.hash || rc.blockHash !== block.hash || tx.blockNumber !== block.number || rc.blockNumber !== block.number
        || BigInt(block.number) > BigInt(anchor.data.number) || (block.number === anchor.data.number && block.hash !== anchor.data.hash)
        || tx.transactionIndex !== rc.transactionIndex || index > BigInt(Number.MAX_SAFE_INTEGER) || block.transactions[Number(index)] !== tx.hash
        || timestamp > BigInt(anchor.data.timestamp) || BigInt(rc.gasUsed) > BigInt(tx.gas)
        || new Set(rc.logs.map((log) => log.logIndex)).size !== rc.logs.length || (rc.status === '0x0' && rc.logs.length > 0)) throw new CurveSourceReadError('invalid-response');
      for (const log of rc.logs) if (log.transactionHash !== tx.hash || log.blockHash !== block.hash || log.blockNumber !== block.number || log.transactionIndex !== tx.transactionIndex) throw new CurveSourceReadError('invalid-response');
      const executionFee = BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice);
      if (executionFee >= 2n ** 256n) throw new CurveSourceReadError('invalid-response');
      const l1 = quantity.safeParse(rc.l1Fee); const blobUsed = quantity.safeParse(rc.blobGasUsed); const blobPrice = quantity.safeParse(rc.blobGasPrice);
      const blobFee = blobUsed.success && blobPrice.success ? BigInt(blobUsed.data) * BigInt(blobPrice.data) : null;
      const walletTransfers: CurveWalletTransfer[] = []; let transferCoverage: CurveSourceTransaction['transferCoverage'] = 'receipt-erc20-logs';
      for (const log of rc.logs) if (log.topics[0] === ERC20_TRANSFER_TOPIC && log.topics.length === 3) {
        try {
          const from = addressWord(log.topics[1]); const to = addressWord(log.topics[2]);
          if (from !== scope.address && to !== scope.address) continue;
          if (!word.safeParse(log.data).success || walletTransfers.length >= 100) throw new CurveSourceReadError('invalid-response');
          walletTransfers.push({ sourceId: `${network.chainId}:${tx.hash}:transfer:${uint(log.logIndex)}`, logIndex: uint(log.logIndex), token: log.address, from, to, direction: from === scope.address ? (to === scope.address ? 'self' : 'out') : 'in', rawAmount: uint(log.data), decimals: null, amount: null, attribution: 'not-attributed-to-pools', raw: rawLog(log) });
        } catch { transferCoverage = 'partial-invalid-logs'; }
      }
      if (tx.from !== scope.address && walletTransfers.length === 0) throw new CurveSourceReadError('address-not-observed');
      headers.set(block.number, block);
      verified.push({ logs: rc.logs, transaction: {
        hash: tx.hash, blockNumber: uint(block.number), blockHash: block.hash, transactionIndex: uint(tx.transactionIndex), timestamp: new Date(Number(timestamp) * 1000).toISOString(), from: tx.from, to: tx.to,
        relation: tx.from === scope.address ? 'transaction-sender' : 'erc20-transfer-party', executionStatus: rc.status === '0x1' ? 'success' : 'failed', swapStatus: 'no-supported-exchange', poolExchanges: [], walletTransfers, unverifiedSwapLogs: [], transferCoverage, walletLegAlignment: 'not-attributed-to-pools',
        feeComponents: { gasUsed: uint(rc.gasUsed), effectiveGasPriceWei: uint(rc.effectiveGasPrice), executionFeeWei: executionFee.toString(), l1FeeWei: l1.success ? uint(l1.data) : null, blobFeeWei: blobFee !== null && blobFee < 2n ** 256n ? blobFee.toString() : null, totalFeeWei: null, basis: 'receipt-components-only', payer: tx.from },
        raw: { transactionValueHex: tx.value, gasUsedHex: rc.gasUsed, effectiveGasPriceHex: rc.effectiveGasPrice },
      } });
    } catch (error) { const reason = failure(error); unverifiedTransactions.push({ hash: txHash, reason }); reasons.add(reason); }
  }
  let poolChecks = 0; const pools = new Map<string, CurvePoolEvidence | CurveSourceIssue>();
  function poolCall(selector: string, pool: string, blockHash: string): RpcCall {
    return { method: 'eth_call', params: [{ to: deployment.factory, data: selector + pool.slice(2).padStart(64, '0'), gas: '0x30d40' }, { blockHash, requireCanonical: true }] };
  }
  async function poolAt(pool: string, blockHash: string): Promise<CurvePoolEvidence> {
    const key = `${blockHash}:${pool}`; const cached = pools.get(key);
    if (cached !== undefined) { if (typeof cached === 'string') throw new CurveSourceReadError(cached); return cached; }
    try {
      if (poolChecks >= LIMITS.maxPoolChecks) throw new CurveSourceReadError('pool-limit');
      if (!canSpend(6)) throw new CurveSourceReadError('request-limit');
      poolChecks++;
      const first = await rpc([SELECTORS.implementation, SELECTORS.isMeta, SELECTORS.nCoins].map((selector) => poolCall(selector, pool, blockHash)));
      const implementationWord = word.parse(required(first[0])); const implementation = addressWord(implementationWord);
      if (/^0x0{40}$/.test(implementation)) throw new CurveSourceReadError('unregistered-pool');
      if (implementation !== deployment.plainImplementation) throw new CurveSourceReadError('unsupported-pool');
      const meta = word.parse(required(first[1])); const countWord = word.parse(required(first[2])); const n = BigInt(countWord);
      if (BigInt(meta) !== 0n) throw new CurveSourceReadError('unsupported-pool');
      if (n < 2n || n > 8n) throw new CurveSourceReadError('invalid-response');
      const nCoins = Number(n);
      const second = await rpc([SELECTORS.coins, SELECTORS.assetTypes, SELECTORS.decimals].map((selector) => poolCall(selector, pool, blockHash)));
      const coinWords = dynamicWords(required(second[0]), nCoins); const coins = coinWords.words.map(addressWord);
      if (coins.some((coin) => /^0x0{40}$/.test(coin) || coin === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') || new Set(coins).size !== nCoins) throw new CurveSourceReadError('unsupported-pool');
      const assetWords = dynamicWords(required(second[1]), nCoins);
      if (assetWords.words.some((value) => BigInt(value) !== 0n)) throw new CurveSourceReadError('unsupported-pool');
      let precision: (number | null)[] = Array(nCoins).fill(null); let decimalRaw: string | null = null;
      try {
        const decimalWords = dynamicWords(required(second[2]), nCoins); decimalRaw = decimalWords.raw;
        precision = decimalWords.words.map((value) => BigInt(value) <= 255n ? Number(BigInt(value)) : null);
        if (precision.includes(null)) reasons.add('metadata-unavailable');
      } catch { reasons.add('metadata-unavailable'); }
      const result: CurvePoolEvidence = { factory: deployment.factory, implementation, nCoins, coins, assetTypes: Array(nCoins).fill(0), decimals: precision, isMeta: false, classification: 'factory-declared-standard-erc20', decimalsBasis: 'factory-registration', raw: { implementation: implementationWord, isMeta: meta, nCoins: countWord, coins: coinWords.raw, assetTypes: assetWords.raw, decimals: decimalRaw } };
      pools.set(key, result); return result;
    } catch (error) { pools.set(key, failure(error)); throw error; }
  }
  for (const entry of verified) {
    const tx = entry.transaction;
    for (const log of entry.logs) {
      if (log.topics[0] !== CURVE_EXCHANGE_TOPIC) continue;
      try {
        if (log.topics.length !== 2 || log.data.length !== 258 || tx.poolExchanges.length >= 30) throw new CurveSourceReadError('invalid-exchange-log');
        const buyer = addressWord(log.topics[1]); const words = log.data.slice(2).match(/.{64}/g)!;
        const soldId = BigInt(`0x${words[0]}`); const boughtId = BigInt(`0x${words[2]}`);
        // Both identifiers are int128 ABI fields. Negative or noncanonical encodings cannot index a pool.
        if (soldId > 7n || boughtId > 7n || soldId === boughtId) throw new CurveSourceReadError('invalid-exchange-log');
        const registration = await poolAt(log.address, tx.blockHash);
        if (soldId >= BigInt(registration.nCoins) || boughtId >= BigInt(registration.nCoins)) throw new CurveSourceReadError('invalid-exchange-log');
        const tokensSoldRaw = uint(`0x${words[1]}`); const tokensBoughtRaw = uint(`0x${words[3]}`);
        const soldDecimals = registration.decimals[Number(soldId)]; const boughtDecimals = registration.decimals[Number(boughtId)];
        tx.poolExchanges.push({ sourceId: `${network.chainId}:${tx.hash}:curve:${uint(log.logIndex)}`, logIndex: uint(log.logIndex), pool: log.address, buyer, buyerRole: 'pool-caller-not-recipient', receiver: null,
          soldId: soldId.toString(), boughtId: boughtId.toString(), soldToken: registration.coins[Number(soldId)], boughtToken: registration.coins[Number(boughtId)], tokensSoldRaw, tokensBoughtRaw, soldDecimals, boughtDecimals,
          tokensSold: soldDecimals === null ? null : formatHoldingAmount(tokensSoldRaw, soldDecimals), tokensBought: boughtDecimals === null ? null : formatHoldingAmount(tokensBoughtRaw, boughtDecimals), fee: null,
          amountsRepresent: 'pool-exchange-event', walletAllocation: 'not-attributed', registration, raw: rawLog(log),
        });
      } catch (error) { const reason = failure(error); tx.unverifiedSwapLogs.push({ logIndex: uint(log.logIndex), pool: log.address, reason }); reasons.add(reason); }
    }
    tx.swapStatus = tx.unverifiedSwapLogs.length ? 'unverified' : tx.poolExchanges.length ? 'verified-pools' : 'no-supported-exchange';
    const metadata = new Map<string, number | null>();
    for (const event of tx.poolExchanges) for (let i = 0; i < event.registration.nCoins; i++) {
      const token = event.registration.coins[i]; const value = event.registration.decimals[i];
      metadata.set(token, metadata.has(token) && metadata.get(token) !== value ? null : value);
    }
    for (const leg of tx.walletTransfers) { leg.decimals = metadata.get(leg.token) ?? null; leg.amount = leg.decimals === null ? null : formatHoldingAmount(leg.rawAmount, leg.decimals); }
  }
  active();
  const checked = new Map(headers); checked.set(anchor.data.number, anchor.data);
  try {
    const entries = [...checked.values()];
    const final = await rpc(entries.map((block) => ({ method: 'eth_getBlockByNumber', params: [block.number, false] })), true);
    for (let i = 0; i < entries.length; i++) {
      const block = headerSchema.safeParse(required(final[i]));
      if (!block.success || block.data.number !== entries[i].number || block.data.hash !== entries[i].hash || block.data.timestamp !== entries[i].timestamp) throw new CurveSourceReadError('snapshot-changed');
    }
  } catch (error) { if (deps.signal?.aborted) throw new CurveSourceReadError('aborted'); if (error instanceof CurveSourceReadError && ['byte-limit', 'rate-limit', 'request-limit', 'time-limit'].includes(error.code)) throw error; throw new CurveSourceReadError('snapshot-changed'); }
  active();
  if (now() - anchorTime > 3_600_000) throw new CurveSourceReadError('snapshot-unavailable');
  const transactions = verified.map((entry) => entry.transaction);
  const result = curveSourceResultSchema.parse({ version: '2026-09-10.1', ownerId: scope.ownerId, scope, requestedAt: new Date(started).toISOString(), fetchedAt: new Date(now()).toISOString(), status: 'partial', ownership: 'not-verified', valuation: null, taxImport: false,
    source: { rpcUrl: network.rpcUrl, factory: deployment.factory, plainImplementation: deployment.plainImplementation, deploymentSource: CURVE_SOURCE_DEPLOYMENT_URL, abiSource: CURVE_SOURCE_ABI_URL, independentVerification: false },
    snapshot: { number: uint(anchor.data.number), hash: anchor.data.hash, timestamp: new Date(anchorTime).toISOString(), basis: 'rpc-finalized', hashRechecked: true },
    coverage: { basis: 'supplied-transaction-hashes', accountHistory: 'not-discovered', completeness: 'unverified', atomicity: 'per-transaction-not-atomic', poolScope: 'pinned-plain-ng-standard-erc20', selectedCount: scope.transactionHashes.length,
      failedCount: transactions.filter((tx) => tx.executionStatus === 'failed').length, noSwapCount: transactions.filter((tx) => tx.executionStatus === 'success' && tx.swapStatus === 'no-supported-exchange').length, verifiedSwapCount: transactions.filter((tx) => tx.poolExchanges.length > 0).length, reasons: [...reasons] },
    transactions, unverifiedTransactions, stats: { rpcCalls, httpRequests, responseBytes, durationMs: Math.max(0, now() - started) },
  });
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > LIMITS.maxTotalBytes) throw new CurveSourceReadError('byte-limit');
  return result;
}
