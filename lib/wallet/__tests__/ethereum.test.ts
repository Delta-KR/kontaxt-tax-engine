import { describe, expect, it, vi } from 'vitest';
import { createWalletRpc } from '../ethereum';

describe('wallet fixed-origin transport (mocked HTTP)', () => {
  it('posts only to the fixed provider, has a timeout and forbids redirects', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' })));
    expect(await createWalletRpc(fetcher)('eth_chainId', [])).toBe('0x1');
    expect(fetcher.mock.calls[0][0]).toBe('https://ethereum-rpc.publicnode.com');
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect(fetcher.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
  it.each([403, 429, 500])('fails closed on HTTP %s without retry', async (status) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('provider detail', { status }));
    await expect(createWalletRpc(fetcher)('eth_chainId', [])).rejects.not.toThrow('provider detail'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects mismatched ids, JSON-RPC errors, and oversized bodies', async () => {
    for (const body of [{ jsonrpc: '2.0', id: 2, result: '0x1' }, { jsonrpc: '2.0', id: 1, error: { code: -32000 } }, 'a'.repeat(512001)]) {
      await expect(createWalletRpc(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body)))('eth_chainId', [])).rejects.toThrow();
    }
  });
});
