import 'server-only';
import { z } from 'zod';

// Fixed provider/methods. User input can never supply a URL or an arbitrary RPC call.
export const ETHEREUM_RPC_URL = 'https://ethereum-rpc.publicnode.com';
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MAX_RESPONSE_BYTES = 512_000;
export type WalletRpc = (method: string, params: unknown[]) => Promise<unknown>;

export class WalletReadError extends Error {}
const providerMessage = '조회 제공처에 연결하지 못했어요. 잠시 후 다시 시도하거나 탐색기에서 공개 내역을 확인해 주세요.';
const malformedMessage = '제공처의 기록 형식을 확인하지 못했어요. 이 구간은 조회 완료로 처리하지 않았어요.';

/** No automatic retries or provider rotation on a denied/limited response. */
export function createWalletRpc(fetcher: typeof fetch = fetch): WalletRpc {
  let sequence = 0;
  return async (method, params) => {
    const id = ++sequence;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetcher(ETHEREUM_RPC_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        cache: 'no-store', redirect: 'error', signal: controller.signal,
      });
      if (!response.ok) throw new WalletReadError(providerMessage);
      const reader = response.body?.getReader();
      if (!reader) throw new WalletReadError(malformedMessage);
      const decoder = new TextDecoder();
      let text = ''; let size = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_RESPONSE_BYTES) throw new WalletReadError('응답이 커서 조회를 멈췄어요. 기간을 더 짧게 골라 주세요.');
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); }
      const body = z.object({ jsonrpc: z.literal('2.0'), id: z.literal(id), result: z.unknown(), error: z.unknown().optional() }).parse(JSON.parse(text));
      if (body.error !== undefined || body.result === undefined) throw new WalletReadError(providerMessage);
      return body.result;
    } catch (error) {
      throw error instanceof WalletReadError ? error : new WalletReadError(providerMessage);
    } finally { clearTimeout(timeout); }
  };
}
