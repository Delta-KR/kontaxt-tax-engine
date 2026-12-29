import 'server-only';
import { WalletReadError } from './ethereum';

interface Header { number: number; timestamp: number }
const invalid = '요청한 기간의 블록 경계를 확인하지 못했어요. 같은 기간을 다시 조회해 주세요.';
const limit = '요청한 기간의 블록 경계를 조회 한도 안에 확인하지 못했어요. 잠시 후 다시 조회해 주세요.';
const MAX_SEARCH_HEADERS = 64;

/**
 * Locate exact [start, end) boundaries below an already verified finalized header.
 * Twelve seconds is only a first-probe hint. Every bracket is established from
 * observed headers, and each returned boundary has an observed predecessor.
 * Cached interpolation probes keep near-history searches short; binary search
 * bounds the remaining work when timestamps are irregular or slots are missed.
 */
export async function finalizedBlockRange(anchor: Header, time: { start: number; end: number }, readBlock: (number: number) => Promise<Header>) {
  const validHeader = (header: Header | null | undefined): header is Header => Boolean(header
    && Number.isSafeInteger(header.number) && header.number >= 0 && header.number < Number.MAX_SAFE_INTEGER
    && Number.isSafeInteger(header.timestamp) && header.timestamp >= 0);
  if (!validHeader(anchor) || !Number.isSafeInteger(time.start) || !Number.isSafeInteger(time.end) || time.start >= time.end)
    throw new WalletReadError(invalid);
  const headers = new Map<number, Header>([[anchor.number, anchor]]);
  async function read(number: number) {
    if (headers.has(number)) return headers.get(number)!;
    if (headers.size > MAX_SEARCH_HEADERS) throw new WalletReadError(limit);
    const header = await readBlock(number);
    if (!validHeader(header) || header.number !== number || header.number > anchor.number) throw new WalletReadError(invalid);
    // Ethereum canonical header timestamps increase strictly with block height.
    // An inconsistent provider response cannot establish an empty/completed range.
    for (const sample of headers.values()) {
      if ((sample.number < number && sample.timestamp >= header.timestamp)
        || (sample.number > number && sample.timestamp <= header.timestamp)) throw new WalletReadError(invalid);
    }
    headers.set(number, header); return header;
  }
  function bracket(target: number) {
    let lower: Header | undefined; let upper = anchor;
    for (const header of headers.values()) {
      if (header.timestamp < target) {
        if (!lower || header.number > lower.number) lower = header;
      } else if (header.number < upper.number) upper = header;
    }
    return { lower, upper };
  }
  async function lowerBound(target: number) {
    if (target > anchor.timestamp) return anchor.number + 1;
    let { lower, upper } = bracket(target);
    let distance = Math.max(1, Math.ceil((upper.timestamp - target) / 12));
    while (!lower && upper.number > 0) {
      await read(Math.max(0, upper.number - distance));
      ({ lower, upper } = bracket(target));
      distance = Math.min(anchor.number, distance * 2);
    }
    // Block zero has no predecessor; its observed timestamp establishes the edge.
    if (!lower) return 0;
    let interpolations = 0;
    while (upper.number - lower.number > 1) {
      if (interpolations++ < 2) {
        const offset = Math.floor((upper.number - lower.number) * ((target - lower.timestamp) / (upper.timestamp - lower.timestamp)));
        const number = Math.max(lower.number + 1, Math.min(upper.number - 1, lower.number + offset));
        const probe = await read(number);
        // Prove adjacency immediately when interpolation lands on the boundary.
        const neighbor = number + (probe.timestamp < target ? 1 : -1);
        if (neighbor > lower.number && neighbor < upper.number) await read(neighbor);
      } else await read(lower.number + Math.floor((upper.number - lower.number) / 2));
      const next = bracket(target); lower = next.lower!; upper = next.upper;
    }
    return upper.number;
  }
  const from = await lowerBound(time.start);
  const to = Math.min(anchor.number, (await lowerBound(time.end)) - 1);
  return { from, to };
}
