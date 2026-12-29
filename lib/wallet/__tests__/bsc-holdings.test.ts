import { afterEach, describe, expect, it, vi } from "vitest";
import { readBscHoldings, BscHoldingsReadError } from "../bsc-holdings.server";
import {
  BSC_HOLDINGS_NETWORK,
  BSC_HOLDINGS_LIMITS,
  bscHoldingsRequestSchema,
  bscHoldingsResultSchema,
  bscHoldingsJson,
  bscHoldingsCsv,
  formatBscHoldingAmount,
} from "../bsc-holdings";
const NOW = Date.parse("2026-09-10T09:00:00Z");
const OWNER = "00000000-0000-4000-8000-000000000001",
  OTHER = "00000000-0000-4000-8000-000000000002";
const ADDRESS = `0x${"a".repeat(40)}`;
const contract = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const abi = (n: number | bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const BLOCK = {
  number: "0x100",
  hash: hash(256),
  timestamp: hex(NOW / 1000 - 10),
};
const request = {
  ownerId: OWNER,
  brand: "binance-wallet",
  network: "bsc",
  address: ADDRESS,
  tokenContracts: [contract(10)],
} as const;
type Call = { id: number; jsonrpc: string; method: string; params: unknown[] };
type Config = {
  chain?: unknown;
  timestamp?: string;
  native?: unknown;
  balance?: unknown;
  decimals?: unknown;
  changed?: boolean;
  hook?: (calls: Call[]) => Response | null;
};
function mock(config: Config = {}) {
  const observed: {
    url: string;
    init: RequestInit | undefined;
    calls: Call[];
  }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const calls: Call[] = JSON.parse(String(init?.body));
    observed.push({ url: String(url), init, calls });
    const hook = config.hook?.(calls);
    if (hook) return hook;
    return Response.json(
      calls
        .map((call) => {
          let result: unknown;
          if (call.method === "eth_chainId") result = config.chain ?? "0x38";
          else if (call.method === "eth_getBlockByNumber")
            result = {
              ...BLOCK,
              timestamp: config.timestamp ?? BLOCK.timestamp,
              ...(config.changed && call.params[0] !== "finalized"
                ? { hash: hash(99) }
                : {}),
            };
          else if (call.method === "eth_getBalance")
            result = config.native ?? hex(9007199254740993123456789n);
          else if (call.method === "eth_call")
            result =
              (call.params[0] as { data: string }).data === "0x313ce567"
                ? (config.decimals ?? abi(6))
                : (config.balance ?? abi(9007199254740993123456789n));
          else throw new Error("Unexpected RPC method");
          return { id: call.id, jsonrpc: "2.0", result };
        })
        .reverse(),
    );
  });
  return { fetcher, observed };
}
const dependencies = (fetch: typeof globalThis.fetch) => ({
  expectedOwnerId: OWNER,
  fetch,
  now: () => NOW,
  requestBudget: vi.fn(async () => ({ ok: true })),
});
afterEach(() => vi.useRealTimers());
describe("BSC holdings fixed public source", () => {
  it("pins native BNB and listed token state to a rechecked finalized block hash", async () => {
    const { fetcher, observed } = mock(),
      deps = dependencies(fetcher),
      result = await readBscHoldings(request, deps);
    expect(result).toMatchObject({
      ownerId: OWNER,
      status: "snapshot",
      ownership: "not-verified",
      valuation: null,
      taxImport: false,
      snapshot: {
        number: "256",
        hash: BLOCK.hash,
        hashRechecked: true,
        ageMs: 10000,
      },
      coverage: {
        basis: "native-and-user-listed-contracts",
        discovery: "not-performed",
        walletCompleteness: "unverified",
        requestedTokenCount: 1,
        balanceConfirmedCount: 2,
        decimalsConfirmedCount: 1,
      },
      stats: { logicalRpcRequests: 6, httpRequests: 4 },
    });
    expect(result.assets[0]).toMatchObject({
      assetId: "56:native",
      symbol: "BNB",
      name: "BNB",
      rawAmount: "9007199254740993123456789",
      amount: "9007199.254740993123456789",
      decimals: 18,
    });
    expect(result.assets[1]).toMatchObject({
      assetId: `56:token-contract:${contract(10)}`,
      kind: "token-contract",
      contract: contract(10),
      symbol: null,
      name: null,
      rawAmount: "9007199254740993123456789",
      amount: "9007199254740993123.456789",
      decimals: 6,
    });
    expect(deps.requestBudget).toHaveBeenCalledTimes(6);
    expect(deps.requestBudget).toHaveBeenCalledWith("bsc");
    for (const entry of observed) {
      expect(entry.url).toBe(BSC_HOLDINGS_NETWORK.rpcUrl);
      expect(entry.init).toMatchObject({
        method: "POST",
        cache: "no-store",
        redirect: "error",
      });
      expect(new Headers(entry.init?.headers).has("Authorization")).toBe(false);
      for (const call of entry.calls.filter((c) =>
        ["eth_getBalance", "eth_call"].includes(c.method),
      ))
        expect(call.params[1]).toEqual({
          blockHash: BLOCK.hash,
          requireCanonical: true,
        });
      for (const call of entry.calls.filter((c) => c.method === "eth_call")) {
        expect(call.params[0]).toMatchObject({
          to: contract(10),
          gas: "0x30d40",
        });
        expect([
          "0x313ce567",
          `0x70a08231${ADDRESS.slice(2).padStart(64, "0")}`,
        ]).toContain((call.params[0] as { data: string }).data);
      }
    }
    expect(observed.at(-1)?.calls).toMatchObject([
      { method: "eth_getBlockByNumber", params: ["0x100", false] },
    ]);
    expect(result.source).toMatchObject({
      historicalArchive: false,
      contractStandardVerification: "not-performed",
      metadataBasis: "rpc-decimals-only",
    });
  });
  it("attempts both calls for all18 contracts while preserving40 logical RPC and21 HTTP caps", async () => {
    const tokenContracts = Array.from({ length: 18 }, (_, i) =>
        contract(i + 1),
      ),
      { fetcher, observed } = mock(),
      deps = dependencies(fetcher),
      result = await readBscHoldings({ ...request, tokenContracts }, deps);
    expect(result.assets).toHaveLength(19);
    expect(result.status).toBe("snapshot");
    expect(result.stats).toMatchObject({
      logicalRpcRequests: 40,
      httpRequests: 21,
    });
    expect(observed.flatMap((x) => x.calls)).toHaveLength(40);
    expect(deps.requestBudget).toHaveBeenCalledTimes(40);
    expect(
      result.assets
        .slice(1)
        .every((x) => x.decimals === 6 && x.balanceStatus === "rpc-confirmed"),
    ).toBe(true);
  });
  it("treats an empty contract list as requested native-only scope and confirmed zero as zero", async () => {
    const { fetcher, observed } = mock({ native: "0x0" }),
      result = await readBscHoldings(
        { ...request, tokenContracts: [] },
        dependencies(fetcher),
      );
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0]).toMatchObject({
      rawAmount: "0",
      amount: "0",
      balanceStatus: "rpc-confirmed",
    });
    expect(result.coverage).toMatchObject({
      requestedTokenCount: 0,
      discovery: "not-performed",
      walletCompleteness: "unverified",
    });
    expect(
      observed.flatMap((x) => x.calls).some((x) => x.method === "eth_call"),
    ).toBe(false);
    expect(result.stats.logicalRpcRequests).toBe(4);
  });
  it.each([
    { privateKey: "forbidden" },
    { seedPhrase: "forbidden" },
    { credentials: { apiKey: "forbidden" } },
    { rpcUrl: "https://evil.invalid" },
    { network: "ethereum" },
    { address: "wallet.bnb" },
    { ownerId: "bad" },
    { brand: "unknown-brand" },
    { tokenContracts: [contract(0)] },
    { tokenContracts: ["https://evil.invalid"] },
    { tokenContracts: Array.from({ length: 19 }, (_, i) => contract(i + 1)) },
    { tokenContracts: [contract(1), contract(1)] },
  ])(
    "rejects malformed, credential and URL input before the network: %j",
    async (patch) => {
      const { fetcher } = mock(),
        deps = dependencies(fetcher);
      await expect(
        readBscHoldings({ ...request, ...patch }, deps),
      ).rejects.toMatchObject({ code: "invalid-request" });
      expect(fetcher).not.toHaveBeenCalled();
      expect(deps.requestBudget).not.toHaveBeenCalled();
    },
  );
  it("requires the authenticated server owner even if dependencies are absent at runtime", async () => {
    const { fetcher } = mock();
    for (const expectedOwnerId of [OTHER, "", undefined])
      await expect(
        readBscHoldings(request, {
          ...dependencies(fetcher),
          expectedOwnerId: expectedOwnerId as string,
        }),
      ).rejects.toMatchObject({ code: "owner-mismatch" });
    await expect(
      readBscHoldings(request, undefined as never),
    ).rejects.toMatchObject({ code: "owner-mismatch" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("normalizes case, rejects duplicate contracts after normalization and keeps brands as labels", () => {
    const token = "0xAbCd000000000000000000000000000000000000";
    expect(
      bscHoldingsRequestSchema.parse({
        ...request,
        address: ADDRESS.toUpperCase().replace("0X", "0x"),
        tokenContracts: [token],
      }).tokenContracts,
    ).toEqual([token.toLowerCase()]);
    expect(
      bscHoldingsRequestSchema.safeParse({
        ...request,
        tokenContracts: [token, token.toLowerCase()],
      }).success,
    ).toBe(false);
    for (const brand of [
      "binance-wallet",
      "bitget-wallet",
      "metamask",
      "exodus",
      "trust-wallet",
      "rabby",
      "coinbase-wallet",
      "ledger",
      "trezor",
      "other",
    ])
      expect(
        bscHoldingsRequestSchema.safeParse({ ...request, brand }).success,
      ).toBe(true);
  });
  it.each(["0x1", "56", 56])(
    "rejects wrong or malformed chain identity (%s)",
    async (chain) => {
      const { fetcher } = mock({ chain });
      await expect(
        readBscHoldings(request, dependencies(fetcher)),
      ).rejects.toMatchObject({ code: "wrong-chain" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it.each([NOW / 1000 - 3601, NOW / 1000 + 31, 2n ** 255n])(
    "rejects stale, future or unsafe finalized timestamp (%s)",
    async (timestamp) => {
      const { fetcher } = mock({ timestamp: hex(timestamp) });
      await expect(
        readBscHoldings(request, dependencies(fetcher)),
      ).rejects.toMatchObject({ code: "snapshot-unavailable" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it.each([NaN, Infinity, -1, 1.5])(
    "rejects invalid clock before network (%s)",
    async (now) => {
      const { fetcher } = mock();
      await expect(
        readBscHoldings(request, { ...dependencies(fetcher), now: () => now }),
      ).rejects.toMatchObject({ code: "invalid-request" });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it("discards every balance if the anchor changes or cannot be rechecked", async () => {
    const { fetcher } = mock({ changed: true });
    await expect(
      readBscHoldings(request, dependencies(fetcher)),
    ).rejects.toMatchObject({ code: "snapshot-changed" });
    const h = mock({
      hook: (calls) =>
        calls[0].method === "eth_getBlockByNumber"
          ? new Response("{}", { status: 503 })
          : null,
    });
    await expect(
      readBscHoldings(request, dependencies(h.fetcher)),
    ).rejects.toMatchObject({ code: "snapshot-changed" });
  });
  it.each(["0x", "0x01", abi(256), 18, "18"])(
    "keeps balance raw and decimals unknown for malformed metadata %s",
    async (decimals) => {
      const { fetcher } = mock({ decimals }),
        result = await readBscHoldings(request, dependencies(fetcher));
      expect(result.assets[1]).toMatchObject({
        rawAmount: "9007199254740993123456789",
        amount: null,
        decimals: null,
        metadataStatus: "unavailable",
        metadataIssue: "invalid-response",
      });
      expect(result.status).toBe("partial");
    },
  );
  it("does not turn failed or malformed balances into zero", async () => {
    const { fetcher } = mock({ native: "0x00", balance: "0x" }),
      result = await readBscHoldings(request, dependencies(fetcher));
    expect(result.assets.map((x) => x.rawAmount)).toEqual([null, null]);
    expect(result.assets.map((x) => x.amount)).toEqual([null, null]);
    expect(result.assets[1].decimals).toBe(6);
    expect(result.status).toBe("partial");
  });
  it("preserves per-call errors independently and discards provider error text", async () => {
    const { fetcher } = mock({
      hook: (calls) =>
        calls[0].method === "eth_call"
          ? Response.json([
              {
                jsonrpc: "2.0",
                id: calls[0].id,
                result: abi(12345678901234567890n),
              },
              {
                jsonrpc: "2.0",
                id: calls[1].id,
                error: { code: -32603, message: "secret provider text" },
              },
            ])
          : null,
    });
    const result = await readBscHoldings(request, dependencies(fetcher));
    expect(result.assets[1]).toMatchObject({
      rawAmount: "12345678901234567890",
      amount: null,
      decimals: null,
      metadataIssue: "rpc-error",
    });
    expect(JSON.stringify(result)).not.toContain("secret provider text");
  });
  it("rejects malformed JSON-RPC batch correlation", async () => {
    for (const hook of [
      (calls: Call[]) =>
        Response.json(
          calls.map(() => ({
            jsonrpc: "2.0",
            id: calls[0].id,
            result: "0x38",
          })),
        ),
      (calls: Call[]) =>
        Response.json([{ jsonrpc: "2.0", id: calls[0].id, result: "0x38" }]),
      (calls: Call[]) =>
        Response.json(
          calls.map((c) => ({
            jsonrpc: "2.0",
            id: c.id,
            result: "0x38",
            error: { code: 1 },
          })),
        ),
    ]) {
      const { fetcher } = mock({ hook });
      await expect(
        readBscHoldings(request, dependencies(fetcher)),
      ).rejects.toMatchObject({ code: "invalid-response" });
    }
  });
});
describe("BSC bounded public transport", () => {
  it("reserves budget for every member of a batch before sending it", async () => {
    const { fetcher } = mock();
    let units = 0;
    await expect(
      readBscHoldings(request, {
        ...dependencies(fetcher),
        requestBudget: async () => ({ ok: ++units < 2 }),
      }),
    ).rejects.toMatchObject({ code: "rate-limit" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(units).toBe(2);
  });
  it("can return an unknown native balance after quota refusal only when final verification succeeds", async () => {
    const { fetcher } = mock();
    let units = 0;
    const result = await readBscHoldings(
      { ...request, tokenContracts: [] },
      {
        ...dependencies(fetcher),
        requestBudget: async () => ({ ok: ++units !== 3 }),
      },
    );
    expect(result.status).toBe("partial");
    expect(result.assets[0]).toMatchObject({
      rawAmount: null,
      balanceIssue: "rate-limit",
    });
    expect(result.stats).toMatchObject({
      httpRequests: 2,
      logicalRpcRequests: 3,
    });
    expect(result.snapshot.hashRechecked).toBe(true);
  });
  it("never follows redirects or changed response URLs", async () => {
    for (const response of [
      new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/" },
      }),
      Object.defineProperty(new Response("[]"), "url", {
        value: "https://evil.invalid",
      }),
      Object.defineProperty(new Response("[]"), "redirected", { value: true }),
    ]) {
      const { fetcher, observed } = mock({ hook: () => response });
      await expect(
        readBscHoldings(request, dependencies(fetcher)),
      ).rejects.toMatchObject({ code: "provider-unavailable" });
      expect(observed).toHaveLength(1);
      expect(observed[0].url).toBe(BSC_HOLDINGS_NETWORK.rpcUrl);
    }
  });
  it("caps declared and streamed responses", async () => {
    for (const response of [
      new Response("{}", { headers: { "Content-Length": "512001" } }),
      new Response(" ".repeat(512001)),
    ]) {
      const { fetcher } = mock({ hook: () => response });
      await expect(
        readBscHoldings(request, dependencies(fetcher)),
      ).rejects.toMatchObject({ code: "byte-limit" });
    }
  });
  it("caps accumulated bytes including concurrent token calls and final reserve", async () => {
    const { fetcher } = mock({
      hook: (calls) =>
        calls[0].method === "eth_call"
          ? new Response(
              JSON.stringify(
                calls.map((c, i) => ({
                  jsonrpc: "2.0",
                  id: c.id,
                  result: abi(i === 0 ? 1 : 18),
                })),
              ) + " ".repeat(510000),
            )
          : null,
    });
    await expect(
      readBscHoldings(
        {
          ...request,
          tokenContracts: Array.from({ length: 18 }, (_, i) => contract(i + 1)),
        },
        dependencies(fetcher),
      ),
    ).rejects.toMatchObject({ code: "byte-limit" });
  });
  it("marks unqueried contracts unknown when collection time is consumed but requires final recheck", async () => {
    let clock = NOW;
    const { fetcher, observed } = mock();
    const fetch: typeof globalThis.fetch = async (...args) => {
      const response = await fetcher(...args);
      const calls: Call[] = JSON.parse(String(args[1]?.body));
      if (calls[0].method === "eth_getBalance") clock = NOW + 24001;
      return response;
    };
    const result = await readBscHoldings(request, {
      ...dependencies(fetch),
      now: () => clock,
    });
    expect(result.assets[1]).toMatchObject({
      rawAmount: null,
      amount: null,
      balanceIssue: "time-limit",
      metadataIssue: "time-limit",
    });
    expect(
      observed.flatMap((x) => x.calls).some((x) => x.method === "eth_call"),
    ).toBe(false);
    expect(result.snapshot.hashRechecked).toBe(true);
  });
  it("bounds a hanging fetch, body and quota callback", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const pending = readBscHoldings(request, dependencies(fetcher)),
      check = expect(pending).rejects.toMatchObject({ code: "time-limit" });
    await vi.advanceTimersByTimeAsync(6001);
    await check;
    const quota = readBscHoldings(request, {
        ...dependencies(fetcher),
        requestBudget: () => new Promise(() => {}),
      }),
      quotaCheck = expect(quota).rejects.toMatchObject({ code: "time-limit" });
    await vi.advanceTimersByTimeAsync(6001);
    await quotaCheck;
    const cancel = vi.fn(),
      bodyFetch = vi.fn<typeof fetch>(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('[{"jsonrpc":"2.0"'));
              },
              cancel,
            }),
          ),
      );
    const body = readBscHoldings(request, dependencies(bodyFetch)),
      bodyCheck = expect(body).rejects.toMatchObject({ code: "time-limit" });
    await vi.advanceTimersByTimeAsync(6001);
    await bodyCheck;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("honors cancellation before budget and sanitizes thrown transport errors", async () => {
    const cancellation = new AbortController();
    cancellation.abort();
    const { fetcher } = mock(),
      deps = dependencies(fetcher);
    await expect(
      readBscHoldings(request, { ...deps, signal: cancellation.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(deps.requestBudget).not.toHaveBeenCalled();
    try {
      await readBscHoldings(request, {
        ...deps,
        fetch: async () => {
          throw new Error("https://secret.invalid/?private=secret");
        },
      });
      expect.fail("Expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(BscHoldingsReadError);
      expect(String(error)).not.toContain("secret");
    }
  });
  it("retains full uint256 precision and optional uint8 decimals", () => {
    expect(formatBscHoldingAmount((2n ** 256n - 1n).toString(), 0)).toBe(
      (2n ** 256n - 1n).toString(),
    );
    expect(formatBscHoldingAmount("1", 255)).toBe(`0.${"0".repeat(254)}1`);
    expect(formatBscHoldingAmount("0", 255)).toBe("0");
    for (const raw of ["001", "-1", "1e9", (2n ** 256n).toString()])
      expect(() => formatBscHoldingAmount(raw, 18)).toThrow();
  });
  it("validates exported scope and numeric consistency without discovery or valuation claims", async () => {
    const { fetcher } = mock(),
      result = await readBscHoldings(request, dependencies(fetcher));
    expect(JSON.parse(bscHoldingsJson(result)).assets[1].rawAmount).toBe(
      "9007199254740993123456789",
    );
    const csv = bscHoldingsCsv(result);
    expect(csv).toContain("'9007199254740993123456789");
    expect(csv).toContain("native-and-user-listed-contracts");
    expect(csv).toContain("not-performed");
    expect(csv).toContain(BLOCK.hash);
    for (const bad of [
      { ...result, ownerId: OTHER },
      { ...result, taxImport: true },
      { ...result, valuation: 0 },
      { ...result, assets: [] },
      { ...result, scope: { ...result.scope, tokenContracts: [contract(11)] } },
      {
        ...result,
        source: { ...result.source, rpcUrl: "https://evil.invalid" },
      },
      {
        ...result,
        assets: [
          { ...result.assets[0], symbol: "ETH" },
          ...result.assets.slice(1),
        ],
      },
      {
        ...result,
        assets: [
          { ...result.assets[0], rawAmount: "NaN" },
          ...result.assets.slice(1),
        ],
      },
      {
        ...result,
        assets: [result.assets[0], { ...result.assets[1], amount: "999" }],
      },
      { ...result, coverage: { ...result.coverage, requestedTokenCount: 0 } },
    ])
      expect(bscHoldingsResultSchema.safeParse(bad).success).toBe(false);
    expect(BSC_HOLDINGS_LIMITS.maxLogicalRpcRequests).toBe(40);
  });
});
