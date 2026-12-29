import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BITCOIN_PROVIDER, BITCOIN_WALLET_LIMITS as LIMITS, bitcoinAddressStatsSchema, bitcoinWalletRequestSchema, bitcoinWalletResultSchema, formatBitcoinSats, type BitcoinWalletIssue, type BitcoinWalletResult, type BitcoinWalletTransaction } from './bitcoin';

type ErrorCode = BitcoinWalletIssue | 'invalid-request' | 'invalid-address' | 'owner-mismatch' | 'wrong-network' | 'aborted';
const messages: Record<ErrorCode, string> = {
  'invalid-request': 'Bitcoin 주소와 지갑 종류를 확인해 주세요.', 'invalid-address': 'Bitcoin 메인넷 주소의 형식이나 체크섬이 맞지 않아요. 주소를 다시 확인해 주세요.',
  'owner-mismatch': '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.', 'wrong-network': '제공처의 네트워크가 Bitcoin 메인넷과 달라 조회를 멈췄어요.',
  'provider-unavailable': 'Bitcoin 제공처에 연결하지 못했어요. 잠시 후 다시 조회해 주세요.', 'invalid-response': '제공처의 Bitcoin 기록이 일치하지 않아 조회하지 못했어요.',
  'rate-limit': 'Bitcoin 제공처의 조회 한도에 도달했어요. 잠시 후 다시 조회해 주세요.', 'byte-limit': '응답이 커서 일부 Bitcoin 거래를 확인하지 못했어요.',
  'time-limit': '조회 시간이 길어져 일부 Bitcoin 거래를 확인하지 못했어요.', 'request-limit': '한 번에 확인할 수 있는 조회 횟수에 도달했어요.',
  'incomplete-prevouts': '이 거래의 이전 출력을 확인하지 못해 주소의 지출을 계산하지 않았어요.', 'address-not-observed': '이 거래의 입출력에서 입력한 주소를 확인하지 못했어요.',
  'record-limit': '입출력이 많은 거래여서 이번 조회에 포함하지 못했어요.', 'state-changed': '조회 중 거래의 확정 상태가 달라져 이 기록을 제외했어요.',
  'duplicate-transaction': '같은 거래가 두 번 응답에 포함돼 한 번만 표시해요.', 'aborted': 'Bitcoin 조회를 중단했어요.',
};
export class BitcoinWalletReadError extends Error { constructor(readonly code: ErrorCode) { super(messages[code]); this.name = 'BitcoinWalletReadError'; } }
export interface BitcoinWalletDependencies { expectedOwnerId: string; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal; requestBudget?: () => Promise<{ ok: boolean }>; }

/** Mainnet Base58Check and BIP173/BIP350 decoding. Checksums validate an address, not ownership. */
export function decodeBitcoinAddress(raw: string): { address: string; scriptpubkey: string; type: 'p2pkh' | 'p2sh' | 'witness'; witnessVersion: number | null } {
  const bad = () => { throw new BitcoinWalletReadError('invalid-address'); };
  if (typeof raw !== 'string' || raw.length < 14 || raw.length > 90) return bad();
  if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(raw)) {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let value = 0n;
    for (const char of raw) value = value * 58n + BigInt(alphabet.indexOf(char));
    let hex = value.toString(16); if (hex.length % 2) hex = `0${hex}`;
    const zeros = raw.match(/^1*/)?.[0].length ?? 0; const bytes = Buffer.concat([Buffer.alloc(zeros), value === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex')]);
    if (bytes.length !== 25 || (bytes[0] !== 0 && bytes[0] !== 5)) return bad();
    const body = bytes.subarray(0, 21); const checksum = createHash('sha256').update(createHash('sha256').update(body).digest()).digest().subarray(0, 4);
    if (!checksum.equals(bytes.subarray(21))) return bad();
    const payload = bytes.subarray(1, 21).toString('hex');
    return { address: raw, scriptpubkey: bytes[0] === 0 ? `76a914${payload}88ac` : `a914${payload}87`, type: bytes[0] === 0 ? 'p2pkh' : 'p2sh', witnessVersion: null };
  }
  if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) return bad();
  const lower = raw.toLowerCase(); if (!lower.startsWith('bc1') || lower.lastIndexOf('1') !== 2) return bad();
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'; const data = [...lower.slice(3)].map((char) => alphabet.indexOf(char));
  if (data.length < 7 || data.some((n) => n < 0)) return bad();
  let checksum = 1; const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  for (const n of [3, 3, 0, 2, 3, ...data]) { const top = checksum >>> 25; checksum = ((checksum & 0x1ffffff) << 5) ^ n; for (let i = 0; i < 5; i++) if ((top >>> i) & 1) checksum ^= generators[i]; checksum >>>= 0; }
  const payload = data.slice(0, -6); const version = payload[0];
  if (version > 16 || checksum !== (version === 0 ? 1 : 0x2bc830a3)) return bad();
  let accumulator = 0; let bits = 0; const program: number[] = [];
  for (const n of payload.slice(1)) { accumulator = ((accumulator << 5) | n) & 0xfff; bits += 5; while (bits >= 8) { bits -= 8; program.push((accumulator >>> bits) & 255); } }
  if (bits >= 5 || ((accumulator << (8 - bits)) & 255) !== 0 || program.length < 2 || program.length > 40 || (version === 0 && program.length !== 20 && program.length !== 32)) return bad();
  return { address: lower, scriptpubkey: `${(version === 0 ? 0 : 0x50 + version).toString(16).padStart(2, '0')}${program.length.toString(16).padStart(2, '0')}${Buffer.from(program).toString('hex')}`, type: 'witness', witnessVersion: version };
}

const uint = z.string().regex(/^(0|[1-9]\d{0,79})$/);
const sat = uint.refine((value) => /^(0|[1-9]\d{0,79})$/.test(value) && BigInt(value) <= 2_100_000_000_000_000n);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const outputSchema = z.object({ scriptpubkey: z.string().regex(/^(?:[0-9a-f]{2})*$/).max(20000), scriptpubkey_address: z.string().max(90).nullish(), value: sat });
const inputSchema = z.object({ txid: hash, vout: uint.refine((value) => /^(0|[1-9]\d{0,79})$/.test(value) && BigInt(value) <= 4294967295n), is_coinbase: z.boolean(), prevout: outputSchema.nullish() });
const txSchema = z.object({ txid: hash, fee: sat, vin: z.array(inputSchema).min(1).max(2000), vout: z.array(outputSchema).min(1).max(2000), status: z.object({ confirmed: z.boolean(), block_height: uint.nullish(), block_hash: hash.nullish(), block_time: uint.nullish() }) });
export function parseBitcoinSourceJson(text: string): unknown {
  // Quote numeric tokens outside JSON strings before parsing, preserving cumulative counters above 2^53.
  try { return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => token.startsWith('"') ? token : JSON.stringify(token))); }
  catch { throw new BitcoinWalletReadError('invalid-response'); }
}
function readHash(text: string): string { const parsed = hash.safeParse(text.trim()); if (!parsed.success) throw new BitcoinWalletReadError('invalid-response'); return parsed.data; }
function issue(error: unknown): BitcoinWalletIssue { return error instanceof BitcoinWalletReadError && !['invalid-request', 'invalid-address', 'owner-mismatch', 'wrong-network', 'aborted'].includes(error.code) ? error.code as BitcoinWalletIssue : 'provider-unavailable'; }

export function normalizeBitcoinTransaction(value: unknown, confirmed: boolean, address: string, scriptpubkey: string, timestamp = Date.now()): BitcoinWalletTransaction {
  const parsed = txSchema.safeParse(value); if (!parsed.success) throw new BitcoinWalletReadError('invalid-response'); const tx = parsed.data;
  if (tx.status.confirmed !== confirmed) throw new BitcoinWalletReadError('state-changed');
  if (!confirmed && [tx.status.block_height, tx.status.block_hash, tx.status.block_time].some((value) => value != null)) throw new BitcoinWalletReadError('state-changed');
  if (confirmed && (tx.status.block_height == null || tx.status.block_hash == null || tx.status.block_time == null || BigInt(tx.status.block_time) < 1231006505n || BigInt(tx.status.block_time) > BigInt(Math.floor(timestamp / 1000) + 7200))) throw new BitcoinWalletReadError('invalid-response');
  const isCoinbase = tx.vin.length === 1 && tx.vin[0].is_coinbase;
  if (isCoinbase && (!confirmed || tx.vin[0].prevout != null || tx.fee !== '0')) throw new BitcoinWalletReadError('invalid-response');
  if (!isCoinbase && tx.vin.some((input) => input.is_coinbase)) throw new BitcoinWalletReadError('invalid-response');
  if (!isCoinbase && tx.vin.some((input) => input.prevout == null)) throw new BitcoinWalletReadError('incomplete-prevouts');
  if (!isCoinbase && new Set(tx.vin.map((input) => `${input.txid}:${input.vout}`)).size !== tx.vin.length) throw new BitcoinWalletReadError('invalid-response');
  const totalIn = tx.vin.reduce((sum, input) => sum + (input.prevout ? BigInt(input.prevout.value) : 0n), 0n); const totalOut = tx.vout.reduce((sum, output) => sum + BigInt(output.value), 0n);
  if (totalOut > 2_100_000_000_000_000n || (!isCoinbase && (totalIn > 2_100_000_000_000_000n || totalIn - totalOut !== BigInt(tx.fee)))) throw new BitcoinWalletReadError('invalid-response');
  const legs: BitcoinWalletTransaction['legs'] = [];
  function matches(output: z.infer<typeof outputSchema>) {
    const label = output.scriptpubkey_address; const normalizedLabel = label?.toLowerCase().startsWith('bc1') ? label.toLowerCase() : label;
    if (normalizedLabel === address && output.scriptpubkey !== scriptpubkey) throw new BitcoinWalletReadError('invalid-response');
    return output.scriptpubkey === scriptpubkey;
  }
  if (!isCoinbase) tx.vin.forEach((input, index) => { if (matches(input.prevout!)) legs.push({ sourceId: `bitcoin:${tx.txid}:input:${index}`, index, direction: 'input', valueSats: input.prevout!.value, scriptpubkey: scriptpubkey, previousTxid: input.txid, previousVout: input.vout }); });
  tx.vout.forEach((output, index) => { if (matches(output)) legs.push({ sourceId: `bitcoin:${tx.txid}:output:${index}`, index, direction: 'output', valueSats: output.value, scriptpubkey: scriptpubkey, previousTxid: null, previousVout: null }); });
  if (!legs.length) throw new BitcoinWalletReadError('address-not-observed'); if (legs.length > 100) throw new BitcoinWalletReadError('record-limit');
  const spent = legs.filter((leg) => leg.direction === 'input').reduce((sum, leg) => sum + BigInt(leg.valueSats), 0n); const received = legs.filter((leg) => leg.direction === 'output').reduce((sum, leg) => sum + BigInt(leg.valueSats), 0n);
  return { txid: tx.txid, status: { confirmed, blockHeight: confirmed ? tx.status.block_height! : null, blockHash: confirmed ? tx.status.block_hash! : null, blockTime: confirmed ? new Date(Number(tx.status.block_time) * 1000).toISOString() : null }, receivedSats: received.toString(), spentSats: spent.toString(), netSats: (received - spent).toString(), receivedBtc: formatBitcoinSats(received.toString()), spentBtc: formatBitcoinSats(spent.toString()), netBtc: formatBitcoinSats((received - spent).toString()), legs, feeSats: tx.fee, addressFeeSats: null, feeAttribution: 'whole-transaction-not-allocated', basis: 'indexer-script-matched-inputs-outputs', isCoinbase, rawInputCount: tx.vin.length, rawOutputCount: tx.vout.length };
}

export async function readBitcoinWallet(rawRequest: unknown, deps: BitcoinWalletDependencies): Promise<BitcoinWalletResult> {
  const parsed = bitcoinWalletRequestSchema.safeParse(rawRequest); if (!parsed.success) throw new BitcoinWalletReadError('invalid-request');
  if (!z.string().guid().safeParse(deps.expectedOwnerId).success || parsed.data.ownerId !== deps.expectedOwnerId) throw new BitcoinWalletReadError('owner-mismatch');
  const decoded = decodeBitcoinAddress(parsed.data.address); const scope = { ...parsed.data, address: decoded.address };
  const now = deps.now ?? Date.now; const started = now(); const deadline = started + LIMITS.maxDurationMs; const fetcher = deps.fetch ?? fetch;
  let requests = 0; let responseBytes = 0; let stopped: BitcoinWalletIssue | null = null;
  const active = () => { if (deps.signal?.aborted) throw new BitcoinWalletReadError('aborted'); if (now() >= deadline) throw new BitcoinWalletReadError('time-limit'); };
  async function get(path: string, final = false): Promise<string> {
    active(); if (!final && (stopped || now() >= deadline - 6_000)) throw new BitcoinWalletReadError(stopped ?? 'time-limit');
    if (++requests > LIMITS.maxRequests) throw new BitcoinWalletReadError('request-limit');
    const ceiling = final ? LIMITS.maxTotalBytes : LIMITS.maxTotalBytes - 10000;
    const controller = new AbortController(); const cancel = () => controller.abort(new BitcoinWalletReadError('aborted')); deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new BitcoinWalletReadError('time-limit')), Math.max(1, Math.min(6_000, (final ? deadline : deadline - 6_000) - now())));
    let abortListener: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => { abortListener = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', abortListener, { once: true }); });
    try {
      return await Promise.race([aborted, (async () => {
        if (deps.requestBudget && !(await deps.requestBudget()).ok) throw new BitcoinWalletReadError('rate-limit');
        controller.signal.throwIfAborted();
        const response = await fetcher(`${BITCOIN_PROVIDER.baseUrl}${path}`, { method: 'GET', headers: { Accept: 'application/json, text/plain' }, redirect: 'error', cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted || !response.ok || response.redirected) { await response.body?.cancel().catch(() => {}); controller.signal.throwIfAborted(); throw new BitcoinWalletReadError(response.status === 429 ? 'rate-limit' : 'provider-unavailable'); }
        const declared = response.headers.get('content-length'); if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > LIMITS.maxResponseBytes)) { await response.body?.cancel().catch(() => {}); throw new BitcoinWalletReadError('byte-limit'); }
        const reader = response.body?.getReader(); if (!reader) throw new BitcoinWalletReadError('invalid-response');
        const cancelReader = () => { void reader.cancel().catch(() => {}); }; controller.signal.addEventListener('abort', cancelReader, { once: true });
        let bytes = 0; let text = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
          while (true) { const chunk = await reader.read(); controller.signal.throwIfAborted(); if (chunk.done) break; bytes += chunk.value.byteLength; responseBytes += chunk.value.byteLength; if (bytes > LIMITS.maxResponseBytes || responseBytes > ceiling) throw new BitcoinWalletReadError('byte-limit'); text += decoder.decode(chunk.value, { stream: true }); }
          return text + decoder.decode();
        } finally { controller.signal.removeEventListener('abort', cancelReader); await reader.cancel().catch(() => {}); }
      })()]);
    } catch (error) {
      if (deps.signal?.aborted) throw new BitcoinWalletReadError('aborted');
      const safe = error instanceof BitcoinWalletReadError ? error : new BitcoinWalletReadError('provider-unavailable');
      if (['rate-limit', 'byte-limit', 'time-limit'].includes(safe.code)) stopped = safe.code as BitcoinWalletIssue;
      throw safe;
    } finally { clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (abortListener) controller.signal.removeEventListener('abort', abortListener); }
  }
  if ((await get('/block-height/0')).trim() !== BITCOIN_PROVIDER.genesisHash) throw new BitcoinWalletReadError('wrong-network');
  const beforeHash = readHash(await get('/blocks/tip/hash'));
  const tip = z.object({ id: hash, height: uint, timestamp: uint }).safeParse(parseBitcoinSourceJson(await get(`/block/${beforeHash}`)));
  if (!tip.success || tip.data.id !== beforeHash || BigInt(tip.data.timestamp) > BigInt(Math.floor(now() / 1000) + 7200) || BigInt(tip.data.timestamp) < 1231006505n) throw new BitcoinWalletReadError('invalid-response');
  const info = z.object({ address: z.string(), chain_stats: bitcoinAddressStatsSchema, mempool_stats: bitcoinAddressStatsSchema }).safeParse(parseBitcoinSourceJson(await get(`/address/${scope.address}`)));
  if (!info.success) throw new BitcoinWalletReadError('invalid-response');
  try { if (decodeBitcoinAddress(info.data.address).scriptpubkey !== decoded.scriptpubkey) throw new Error(); } catch { throw new BitcoinWalletReadError('invalid-response'); }
  const confirmedSats = (BigInt(info.data.chain_stats.funded_txo_sum) - BigInt(info.data.chain_stats.spent_txo_sum)).toString();
  const mempoolDeltaSats = (BigInt(info.data.mempool_stats.funded_txo_sum) - BigInt(info.data.mempool_stats.spent_txo_sum)).toString();
  if (!sat.safeParse(confirmedSats).success || BigInt(mempoolDeltaSats) < -2_100_000_000_000_000n || BigInt(mempoolDeltaSats) > 2_100_000_000_000_000n) throw new BitcoinWalletReadError('invalid-response');
  const transactions: BitcoinWalletTransaction[] = []; const seen = new Set<string>();
  async function page(confirmed: boolean): Promise<BitcoinWalletResult['history']['confirmedPage']> {
    const result: BitcoinWalletResult['history']['confirmedPage'] = { state: 'unavailable', received: 0, accepted: 0, skipped: 0, full: false, issues: [] }; const issues = new Set<BitcoinWalletIssue>();
    try {
      const raw = parseBitcoinSourceJson(await get(`/address/${scope.address}/txs/${confirmed ? 'chain' : 'mempool'}`)); const limit = confirmed ? 25 : 50;
      if (!Array.isArray(raw) || raw.length > limit) throw new BitcoinWalletReadError('invalid-response'); result.state = 'available'; result.received = raw.length; result.full = raw.length === limit;
      for (const value of raw) { try { const tx = normalizeBitcoinTransaction(value, confirmed, scope.address, decoded.scriptpubkey, now()); if (seen.has(tx.txid)) throw new BitcoinWalletReadError('duplicate-transaction'); transactions.push(tx); seen.add(tx.txid); result.accepted++; } catch (error) { result.skipped++; issues.add(issue(error)); } }
    } catch (error) { issues.add(issue(error)); }
    result.issues = [...issues]; return result;
  }
  const confirmedPage = await page(true); const mempoolPage = await page(false);
  const afterHash = readHash(await get('/blocks/tip/hash', true)); active();
  if (beforeHash === afterHash) {
    const tipHeight = BigInt(tip.data.height);
    // A stable tip makes a later confirmed height or contradictory tip identity impossible.
    // Older block hashes remain unverified; a changed tip has no observed final height.
    for (let index = transactions.length - 1; index >= 0; index--) {
      const tx = transactions[index]; if (!tx.status.confirmed) continue;
      const height = BigInt(tx.status.blockHeight!);
      if (height > tipHeight || (height === tipHeight) !== (tx.status.blockHash === beforeHash)) {
        transactions.splice(index, 1); confirmedPage.accepted--; confirmedPage.skipped++;
        if (!confirmedPage.issues.includes('state-changed')) confirmedPage.issues.push('state-changed');
      }
    }
  }
  const parsedResult = bitcoinWalletResultSchema.safeParse({ version: '2026-09-10.1', ownerId: scope.ownerId, scope, requestedAt: new Date(started).toISOString(), fetchedAt: new Date(now()).toISOString(), status: 'partial', ownership: 'not-verified', taxImport: false, valuation: null,
    source: { provider: 'Blockstream Esplora', baseUrl: BITCOIN_PROVIDER.baseUrl, docs: BITCOIN_PROVIDER.docs, genesisHash: BITCOIN_PROVIDER.genesisHash, proofVerification: 'not-performed', atomicity: 'not-atomic' },
    address: { scriptpubkey: decoded.scriptpubkey, type: decoded.type, witnessVersion: decoded.witnessVersion, checksum: 'validated' },
    tip: { beforeHash, beforeHeight: tip.data.height, beforeTime: new Date(Number(tip.data.timestamp) * 1000).toISOString(), afterHash, changedDuringRead: beforeHash !== afterHash, basis: 'indexer-tip-observation' },
    holdings: { confirmedSats, confirmedBtc: formatBitcoinSats(confirmedSats), mempoolDeltaSats, mempoolDeltaBtc: formatBitcoinSats(mempoolDeltaSats), spendableSats: null, basis: 'indexer-funded-minus-spent', chainStats: info.data.chain_stats, mempoolStats: info.data.mempool_stats },
    history: { completeness: 'unverified', coverage: 'one-address-first-pages', confirmedPage, mempoolPage, transactions }, stats: { requests, responseBytes, durationMs: Math.max(0, now() - started) },
  });
  if (!parsedResult.success) throw new BitcoinWalletReadError('invalid-response'); const result = parsedResult.data;
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > LIMITS.maxTotalBytes) throw new BitcoinWalletReadError('byte-limit'); return result;
}
