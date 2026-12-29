import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import Papa from "papaparse";
import {
  BITCOIN_PROVIDER,
  type BitcoinWalletResult,
  type BitcoinWalletTransaction,
} from "../bitcoin";
import { BitcoinWalletReadError, readBitcoinWallet } from "../bitcoin.server";
import {
  BITCOIN_HISTORY_LIMITS as LIMITS,
  bitcoinHistoryBatchSchema,
  bitcoinHistoryCheckpointSchema,
  bitcoinHistoryCollectionSchema,
  bitcoinHistoryCsv,
  bitcoinHistoryJson,
  bitcoinHistoryRequestSchema,
  mergeBitcoinHistory,
  type BitcoinHistoryBatch,
  type BitcoinHistoryCheckpoint,
} from "../bitcoin-history";
import {
  BitcoinHistoryInvalidationError,
  initializeBitcoinHistory,
  readBitcoinHistory,
  type BitcoinHistoryReadResult,
} from "../bitcoin-history.server";
import {
  bitcoinHistoryFingerprint,
  bitcoinHistoryResumeSecret,
  signBitcoinContinuation,
  verifyBitcoinContinuation,
} from "../bitcoin-history-resume.server";
import { fetchSourceHttps } from "@/lib/connectors/https-source-transport.server";

vi.mock(
  "@/lib/connectors/https-source-transport.server",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    fetchSourceHttps: vi.fn(() => {
      throw new Error("Unexpected real transport");
    }),
  }),
);

const NOW = Date.parse("2026-09-21T08:00:00Z");
const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER_OWNER = "00000000-0000-4000-8000-000000000002";
const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const SCRIPT = "0014751e76e8199196d454941c45d1b3a323f1433bd6";
const OTHER_SCRIPT = "76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac";
const CHAIN = "a".repeat(32),
  SECRET = "synthetic-history-secret";
const hash = (n: number) => n.toString(16).padStart(64, "0");
const scope = {
  ownerId: OWNER,
  address: ADDRESS,
  network: "bitcoin",
  brand: "exodus",
} as const;
const output = (value: number, ours = true) => ({
  value,
  scriptpubkey: ours ? SCRIPT : OTHER_SCRIPT,
});
function tx(n: number, confirmed = true) {
  return {
    txid: hash(n),
    fee: 500,
    vin: [
      {
        txid: hash(n + 10000),
        vout: 0,
        is_coinbase: false,
        prevout: output(10000),
      },
    ],
    vout: [output(3000), output(6500, false)],
    status: confirmed
      ? {
          confirmed,
          block_height: 900000,
          block_hash: hash(99),
          block_time: NOW / 1000 - 1800,
        }
      : { confirmed },
  };
}
const page = (start = 1, count = 25) =>
  Array.from({ length: count }, (_, i) => tx(start + i));
type Hook = (
  path: string,
  count: number,
  init?: RequestInit,
) => Response | Promise<Response> | undefined;
async function snapshot(
  config: {
    chain?: unknown;
    mempool?: unknown;
    changedTip?: boolean;
    hook?: Hook;
  } = {},
): Promise<BitcoinWalletResult> {
  let tips = 0,
    calls = 0;
  const provider: typeof fetch = async (input, init) => {
    const path = String(input).slice(BITCOIN_PROVIDER.baseUrl.length);
    calls++;
    const hook = config.hook?.(path, calls, init);
    if (hook !== undefined) return hook;
    if (path === "/block-height/0")
      return new Response(BITCOIN_PROVIDER.genesisHash);
    if (path === "/blocks/tip/hash")
      return new Response(hash(++tips > 1 && config.changedTip ? 101 : 100));
    if (path === `/block/${hash(100)}`)
      return Response.json({
        id: hash(100),
        height: 900001,
        timestamp: NOW / 1000 - 600,
      });
    if (path === `/address/${ADDRESS}`)
      return new Response(
        `{"address":"${ADDRESS}","chain_stats":{"tx_count":9007199254740993,"funded_txo_count":3,"funded_txo_sum":9007199254740993123,"spent_txo_count":2,"spent_txo_sum":9007199254740993122},"mempool_stats":{"tx_count":1,"funded_txo_count":0,"funded_txo_sum":0,"spent_txo_count":1,"spent_txo_sum":1}}`,
      );
    if (path === `/address/${ADDRESS}/txs/chain`)
      return Response.json(config.chain ?? page());
    if (path === `/address/${ADDRESS}/txs/mempool`)
      return Response.json(config.mempool ?? [tx(9000, false)]);
    throw new Error(`Unexpected synthetic path: ${path}`);
  };
  return readBitcoinWallet(scope, {
    expectedOwnerId: OWNER,
    fetch: provider,
    now: () => NOW,
  });
}
function signed(result: BitcoinHistoryReadResult): BitcoinHistoryBatch {
  return bitcoinHistoryBatchSchema.parse({
    ...result.batch,
    progress: {
      ...result.batch.progress,
      continuation: result.checkpoint
        ? signBitcoinContinuation(OWNER, CHAIN, result.checkpoint, SECRET)
        : null,
    },
  });
}
async function initial() {
  const source = await snapshot(),
    result = initializeBitcoinHistory(source, CHAIN, NOW),
    batch = signed(result);
  const verified = verifyBitcoinContinuation(
    batch.progress.continuation!,
    OWNER,
    SECRET,
    NOW,
  )!;
  return {
    source,
    batch,
    checkpoint: verified.checkpoint,
    collection: mergeBitcoinHistory(null, batch),
  };
}
function provider(
  c: BitcoinHistoryCheckpoint,
  config: {
    rows?: unknown;
    cursor?: unknown;
    beforeHash?: string;
    afterHash?: string;
    hook?: Hook;
  } = {},
) {
  const calls: { path: string; init?: RequestInit }[] = [];
  let anchors = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = String(input).slice(BITCOIN_PROVIDER.baseUrl.length);
    calls.push({ path, init });
    const hooked = config.hook?.(path, calls.length, init);
    if (hooked !== undefined) return hooked;
    if (path === "/block-height/0")
      return new Response(BITCOIN_PROVIDER.genesisHash);
    if (path === `/block-height/${c.anchor.height}`)
      return new Response(
        ++anchors === 1
          ? (config.beforeHash ?? c.anchor.hash)
          : (config.afterHash ?? c.anchor.hash),
      );
    if (path === `/tx/${c.cursor.txid}`)
      return Response.json(
        config.cursor ?? tx(Number.parseInt(c.cursor.txid, 16)),
      );
    if (path === `/address/${ADDRESS}/txs/chain/${c.cursor.txid}`)
      return Response.json(config.rows ?? page(26));
    throw new Error(`Unexpected synthetic path: ${path}`);
  });
  return { fetch, calls };
}
const deps = (fetch: typeof globalThis.fetch, now = () => NOW + 1000) => ({
  expectedOwnerId: OWNER,
  chain: CHAIN,
  fetch,
  now,
});
function nextRowId(
  row: BitcoinWalletTransaction,
  id: number,
): BitcoinWalletTransaction {
  const result = structuredClone(row);
  result.txid = hash(id);
  for (const leg of result.legs)
    leg.sourceId = `bitcoin:${result.txid}:${leg.direction}:${leg.index}`;
  return result;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Bitcoin initial collection and signed continuation", () => {
  it("seeds only the original confirmed 25 rows, retaining the first holdings and mempool separately", async () => {
    const { source, batch, checkpoint, collection } = await initial();
    expect(batch.progress).toMatchObject({
      state: "more",
      round: 1,
      previousCount: 0,
      totalCount: 25,
      startedAt: NOW,
      expiresAt: NOW + LIMITS.ttlMs,
    });
    expect(checkpoint).toMatchObject({
      scope,
      cursor: { txid: hash(25), blockHeight: "900000", blockHash: hash(99) },
      count: 25,
      round: 1,
    });
    expect(collection.confirmedTransactions).toHaveLength(25);
    expect(collection.snapshot).toEqual(source);
    expect(collection.pages[0]).not.toHaveProperty("transactions");
    expect(collection.snapshot.holdings.chainStats.funded_txo_sum).toBe(
      "9007199254740993123",
    );
  });
  it.each([0, 1, 24])(
    "stops at a valid initial short page of %i without claiming wallet completeness",
    async (count) => {
      const result = initializeBitcoinHistory(
        await snapshot({ chain: page(1, count) }),
        CHAIN,
      );
      expect(result.batch.progress.state).toBe("provider-end");
      expect(result.checkpoint).toBeNull();
      expect(
        JSON.parse(
          bitcoinHistoryJson(mergeBitcoinHistory(null, signed(result))),
        ),
      ).toMatchObject({ completeness: "unverified", taxImport: false });
    },
  );
  it.each([
    "changed-tip",
    "skipped-row",
    "unsorted-height",
    "provider-failure",
  ])("keeps an initial %s snapshot but cannot continue it", async (mode) => {
    const rows = page();
    if (mode === "skipped-row") rows[24].fee++;
    if (mode === "unsorted-height") rows[0].status.block_height = 899999;
    const source = await snapshot({
      chain: rows,
      changedTip: mode === "changed-tip",
      hook: (path) =>
        mode === "provider-failure" && path.endsWith("/txs/chain")
          ? new Response("upstream secret", { status: 503 })
          : undefined,
    });
    const result = initializeBitcoinHistory(source, CHAIN);
    expect(result.batch.progress.state).toBe("unavailable");
    expect(result.checkpoint).toBeNull();
    expect(mergeBitcoinHistory(null, signed(result)).snapshot).toEqual(source);
  });
  it("rejects request extras, empty/oversized tokens, and malformed checkpoint numeric fields without throwing from safeParse", async () => {
    const { checkpoint } = await initial();
    for (const input of [
      { ...scope, continuation: "" },
      { ...scope, continuation: "x".repeat(8193) },
      { ...scope, host: "https://evil.test" },
    ])
      expect(bitcoinHistoryRequestSchema.safeParse(input).success).toBe(false);
    for (const blockHeight of ["-1", "NaN", "1.2", "1e3", "9".repeat(80)])
      expect(
        bitcoinHistoryCheckpointSchema.safeParse({
          ...checkpoint,
          cursor: { ...checkpoint.cursor, blockHeight },
        }).success,
      ).toBe(false);
    for (const changed of [
      { count: 26 },
      { round: 40 },
      { expiresAt: checkpoint.expiresAt + 1 },
      { scope: { ...scope, address: ADDRESS.toUpperCase() } },
    ])
      expect(
        bitcoinHistoryCheckpointSchema.safeParse({ ...checkpoint, ...changed })
          .success,
      ).toBe(false);
  });
  it("authenticates owner, run, all checkpoint content and namespace and rejects token aliases", async () => {
    const { checkpoint } = await initial(),
      token = signBitcoinContinuation(OWNER, CHAIN, checkpoint, SECRET);
    expect(verifyBitcoinContinuation(token, OWNER, SECRET, NOW)).toMatchObject({
      owner: OWNER,
      chain: CHAIN,
      checkpoint,
    });
    for (const wrong of [
      token + "=",
      token.replace(".", ".."),
      token.slice(0, -1) + "!",
      "x".repeat(8193),
    ])
      expect(verifyBitcoinContinuation(wrong, OWNER, SECRET, NOW)).toBeNull();
    expect(
      verifyBitcoinContinuation(token, OTHER_OWNER, SECRET, NOW),
    ).toBeNull();
    expect(
      verifyBitcoinContinuation(token, OWNER, "other-secret", NOW),
    ).toBeNull();
    for (const time of [NOW - 1, checkpoint.expiresAt, NaN])
      expect(verifyBitcoinContinuation(token, OWNER, SECRET, time)).toBeNull();
    const [body] = token.split("."),
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    for (const mutate of [
      (e: typeof payload) => {
        e.chain = "b".repeat(32);
      },
      (e: typeof payload) => {
        e.checkpoint.count = 50;
      },
      (e: typeof payload) => {
        e.checkpoint.cursor.fingerprint = hash(0);
      },
    ]) {
      const changed = structuredClone(payload);
      mutate(changed);
      expect(
        verifyBitcoinContinuation(
          `${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${token.split(".")[1]}`,
          OWNER,
          SECRET,
          NOW,
        ),
      ).toBeNull();
    }
    const wrongNamespace = `${body}.${createHmac("sha256", SECRET)
      .update("kontaxt:wallet-evm-history-continuation:v1:" + body)
      .digest("base64url")}`;
    expect(
      verifyBitcoinContinuation(wrongNamespace, OWNER, SECRET, NOW),
    ).toBeNull();
    expect(() =>
      signBitcoinContinuation(OTHER_OWNER, CHAIN, checkpoint, SECRET),
    ).toThrow();
    expect(() =>
      signBitcoinContinuation(OWNER, CHAIN, checkpoint, ""),
    ).toThrow();
    vi.stubEnv("LEDGER_SIGNING_SECRET", "");
    expect(bitcoinHistoryResumeSecret()).toBeNull();
    vi.stubEnv("LEDGER_SIGNING_SECRET", SECRET);
    expect(bitcoinHistoryResumeSecret()).toBe(SECRET);
  });
  it("fingerprints semantic object fields without sorting transaction/leg arrays", () => {
    expect(
      bitcoinHistoryFingerprint({ b: "9007199254740993", a: [1, 2] }),
    ).toBe(bitcoinHistoryFingerprint({ a: [1, 2], b: "9007199254740993" }));
    expect(bitcoinHistoryFingerprint([1, 2])).not.toBe(
      bitcoinHistoryFingerprint([2, 1]),
    );
    expect(bitcoinHistoryFingerprint("9007199254740993")).not.toBe(
      bitcoinHistoryFingerprint("9007199254740992"),
    );
  });
});

describe("older confirmed pages use fixed public Esplora evidence, synthetic transport only", () => {
  it("performs exactly five ordered GETs, uses the source last row and keeps same-block source ordering", async () => {
    const { checkpoint, collection } = await initial(),
      rows = [...page(26)].reverse(),
      mock = provider(checkpoint, { rows });
    const budget = vi.fn(async () => ({ ok: true }));
    const result = await readBitcoinHistory(checkpoint, {
      ...deps(mock.fetch),
      requestBudget: budget,
    });
    expect(mock.calls.map((call) => call.path)).toEqual([
      "/block-height/0",
      "/block-height/900001",
      `/tx/${hash(25)}`,
      `/address/${ADDRESS}/txs/chain/${hash(25)}`,
      "/block-height/900001",
    ]);
    expect(budget).toHaveBeenCalledTimes(5);
    for (const call of mock.calls) {
      expect(call.init).toMatchObject({
        method: "GET",
        cache: "no-store",
        redirect: "error",
      });
      expect(call.init?.body).toBeUndefined();
      expect(call.init?.headers).not.toHaveProperty("Authorization");
    }
    expect(result.batch.page.transactions.map((row) => row.txid)).toEqual(
      rows.map((row) => row.txid),
    );
    expect(result.checkpoint?.cursor.txid).toBe(hash(26));
    const next = mergeBitcoinHistory(collection, signed(result));
    expect(next.confirmedTransactions).toHaveLength(50);
    expect(next.snapshot).toEqual(collection.snapshot);
    expect(next.pages).toHaveLength(2);
    expect(next.progress.state).toBe("more");
  });
  it("uses the native bounded HTTPS transport by default instead of global fetch", async () => {
    const { checkpoint } = await initial(),
      mock = provider(checkpoint);
    vi.mocked(fetchSourceHttps).mockImplementation(mock.fetch);
    await readBitcoinHistory(checkpoint, {
      expectedOwnerId: OWNER,
      chain: CHAIN,
      now: () => NOW + 1000,
    });
    expect(fetchSourceHttps).toHaveBeenCalledTimes(5);
  });
  it.each([0, 1, 24])(
    "accepts a fully validated short %i page as provider end with no completeness claim",
    async (count) => {
      const { checkpoint, collection } = await initial(),
        mock = provider(checkpoint, { rows: page(26, count) });
      const result = await readBitcoinHistory(checkpoint, deps(mock.fetch));
      expect(result.batch.progress).toMatchObject({
        state: "provider-end",
        totalCount: 25 + count,
        round: 2,
      });
      expect(result.checkpoint).toBeNull();
      const exported = JSON.parse(
        bitcoinHistoryJson(mergeBitcoinHistory(collection, signed(result))),
      );
      expect(exported).toMatchObject({
        completeness: "unverified",
        taxImport: false,
      });
    },
  );
  it.each(["before", "after", "after-bad-page"])(
    "invalidates a changed original anchor %s",
    async (stage) => {
      const { checkpoint } = await initial(),
        mock = provider(checkpoint, {
          beforeHash: stage === "before" ? hash(101) : undefined,
          afterHash: stage !== "before" ? hash(101) : undefined,
          rows: stage === "after-bad-page" ? [null] : undefined,
        });
      await expect(
        readBitcoinHistory(checkpoint, deps(mock.fetch)),
      ).rejects.toMatchObject({
        name: "BitcoinHistoryInvalidationError",
        code: "anchor-changed",
      });
      expect(mock.calls).toHaveLength(stage === "before" ? 2 : 5);
    },
  );
  it.each(["unconfirmed", "height", "block-hash", "selected-evidence"])(
    "invalidates a fully valid same-id cursor with changed %s",
    async (mode) => {
      const { checkpoint } = await initial(),
        cursor = tx(25, mode !== "unconfirmed");
      if (mode === "height") cursor.status.block_height = 899999;
      if (mode === "block-hash") cursor.status.block_hash = hash(98);
      if (mode === "selected-evidence") {
        cursor.vout[0].value++;
        cursor.vout[1].value--;
      }
      const mock = provider(checkpoint, { cursor });
      await expect(
        readBitcoinHistory(checkpoint, deps(mock.fetch)),
      ).rejects.toMatchObject({
        name: "BitcoinHistoryInvalidationError",
        code: "cursor-changed",
      });
      expect(mock.calls).toHaveLength(3);
    },
  );
  it.each([
    "404",
    "malformed-json",
    "wrong-id",
    "invalid-equation",
    "incomplete-prevouts",
    "stale-unconfirmed-metadata",
  ])(
    "preserves previous evidence when the cursor response is %s",
    async (mode) => {
      const { checkpoint, collection } = await initial(),
        before = JSON.stringify(collection),
        cursor = tx(mode === "wrong-id" ? 24 : 25);
      if (mode === "invalid-equation") cursor.fee++;
      if (mode === "incomplete-prevouts")
        (cursor.vin[0] as { prevout: unknown }).prevout = null;
      if (mode === "stale-unconfirmed-metadata")
        cursor.status.confirmed = false;
      const mock = provider(checkpoint, {
        cursor,
        hook: (path) =>
          path.startsWith("/tx/") && ["404", "malformed-json"].includes(mode)
            ? new Response(mode === "404" ? "source secret" : "{", {
                status: mode === "404" ? 404 : 200,
              })
            : undefined,
      });
      const error = await readBitcoinHistory(
        checkpoint,
        deps(mock.fetch),
      ).catch((value: unknown) => value);
      expect(error).toBeInstanceOf(BitcoinWalletReadError);
      expect(error).not.toBeInstanceOf(BitcoinHistoryInvalidationError);
      expect(String(error)).not.toContain("source secret");
      expect(JSON.stringify(collection)).toBe(before);
    },
  );
  it.each([
    "26-rows",
    "duplicate",
    "cursor-echo",
    "above-cursor",
    "above-anchor",
    "ascending-height",
    "same-height-hash",
    "foreign-address",
    "bad-fee",
    "null-prevout",
    "mempool",
    "fractional-sats",
  ])(
    "rejects the complete page for %s and still checks the final original anchor",
    async (mode) => {
      const { checkpoint } = await initial();
      let rows = page(26);
      if (mode === "26-rows") rows.push(tx(51));
      if (mode === "duplicate") rows[24] = rows[0];
      if (mode === "cursor-echo") rows[24] = tx(25);
      if (mode === "above-cursor") {
        rows[0].status.block_height = 900001;
        rows[0].status.block_hash = hash(100);
      }
      if (mode === "above-anchor") rows[0].status.block_height = 900002;
      if (mode === "ascending-height") rows[0].status.block_height = 899999;
      if (mode === "same-height-hash") rows[24].status.block_hash = hash(98);
      if (mode === "foreign-address") {
        rows[24].vin[0].prevout.scriptpubkey = OTHER_SCRIPT;
        rows[24].vout[0].scriptpubkey = OTHER_SCRIPT;
      }
      if (mode === "bad-fee") rows[24].fee++;
      if (mode === "null-prevout")
        (rows[24].vin[0] as { prevout: unknown }).prevout = null;
      if (mode === "mempool") rows[24] = tx(50, false);
      if (mode === "fractional-sats") rows[24].vout[0].value = 0.1;
      const mock = provider(checkpoint, { rows });
      await expect(
        readBitcoinHistory(checkpoint, deps(mock.fetch)),
      ).rejects.toBeInstanceOf(BitcoinWalletReadError);
      expect(mock.calls).toHaveLength(5);
      expect(mock.calls.at(-1)?.path).toBe("/block-height/900001");
    },
  );
  it("caps the fortieth page at 1000 records and treats a short fortieth page as provider-end", async () => {
    const { checkpoint } = await initial(),
      last = { ...checkpoint, count: 975, round: 39 };
    for (const count of [25, 24]) {
      const mock = provider(last, { rows: page(26, count) }),
        result = await readBitcoinHistory(last, deps(mock.fetch));
      expect(result.batch.progress).toMatchObject({
        round: 40,
        totalCount: 975 + count,
        state: count === 25 ? "limit" : "provider-end",
      });
      expect(result.checkpoint).toBeNull();
    }
  });
  it("rejects wrong owners, expired/forged checkpoints and aborted requests before any outbound call", async () => {
    const { checkpoint } = await initial(),
      mock = provider(checkpoint),
      aborted = new AbortController();
    aborted.abort();
    for (const [c, d] of [
      [checkpoint, { ...deps(mock.fetch), expectedOwnerId: OTHER_OWNER }],
      [checkpoint, deps(mock.fetch, () => checkpoint.expiresAt)],
      [{ ...checkpoint, count: 26 }, deps(mock.fetch)],
      [
        { ...checkpoint, cursor: { ...checkpoint.cursor, txid: "invalid" } },
        deps(mock.fetch),
      ],
      [checkpoint, { ...deps(mock.fetch), signal: aborted.signal }],
    ] as const)
      await expect(readBitcoinHistory(c, d)).rejects.toBeInstanceOf(
        BitcoinWalletReadError,
      );
    expect(mock.calls).toHaveLength(0);
  });
  it("keeps a successful page that finishes after TTL, disables further resume and permits its export", async () => {
    const { checkpoint, collection } = await initial();
    let time = checkpoint.expiresAt - 1000;
    const mock = provider(checkpoint, {
      hook: (_path, count) => {
        if (count === 5) time = checkpoint.expiresAt + 1;
        return undefined;
      },
    });
    const result = await readBitcoinHistory(
      checkpoint,
      deps(mock.fetch, () => time),
    );
    expect(result.batch.progress.state).toBe("unavailable");
    expect(result.checkpoint).toBeNull();
    const merged = mergeBitcoinHistory(collection, signed(result));
    expect(merged.confirmedTransactions).toHaveLength(50);
    vi.useFakeTimers();
    vi.setSystemTime(checkpoint.expiresAt + 86400000);
    expect(
      JSON.parse(bitcoinHistoryJson(merged)).confirmedTransactions,
    ).toHaveLength(50);
    expect(bitcoinHistoryCsv(merged)).toContain("initial-mempool");
  });
});

describe("Bitcoin continuation network and resource bounds", () => {
  it.each([
    "wrong-network",
    "redirect",
    "url-mismatch",
    "status-429",
    "declared-size",
    "stream-size",
    "invalid-utf8",
  ])("rejects %s without exposing an upstream response", async (mode) => {
    const { checkpoint } = await initial();
    const mock = provider(checkpoint, {
      hook: (_path, count) => {
        if (count !== 1) return undefined;
        if (mode === "wrong-network") return new Response(hash(0));
        if (mode === "status-429")
          return new Response("source secret", { status: 429 });
        if (mode === "declared-size")
          return new Response("source secret", {
            headers: { "content-length": String(LIMITS.maxResponseBytes + 1) },
          });
        if (mode === "stream-size")
          return new Response("x".repeat(LIMITS.maxResponseBytes + 1));
        if (mode === "invalid-utf8")
          return new Response(new Uint8Array([0xc0, 0x80]));
        const response = new Response(BITCOIN_PROVIDER.genesisHash);
        Object.defineProperty(
          response,
          mode === "redirect" ? "redirected" : "url",
          { value: mode === "redirect" ? true : "https://evil.test" },
        );
        return response;
      },
    });
    const error = await readBitcoinHistory(checkpoint, deps(mock.fetch)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BitcoinWalletReadError);
    expect(String(error)).not.toContain("source secret");
    expect(mock.calls).toHaveLength(1);
  });
  it("enforces cumulative bytes before parsing a fourth response and reserves the final anchor check", async () => {
    const { checkpoint } = await initial();
    const pad = (text: string) => text + " ".repeat(510000 - text.length);
    const mock = provider(checkpoint, {
      hook: (path, count) => {
        if (count === 1) return new Response(pad(BITCOIN_PROVIDER.genesisHash));
        if (count === 2) return new Response(pad(checkpoint.anchor.hash));
        if (count === 3) return new Response(pad(JSON.stringify(tx(25))));
        if (path.includes("/txs/chain/"))
          return new Response(pad(JSON.stringify(page(26))));
        return undefined;
      },
    });
    await expect(
      readBitcoinHistory(checkpoint, deps(mock.fetch)),
    ).rejects.toMatchObject({ code: "byte-limit" });
    expect(mock.calls.at(-1)?.path).toBe("/block-height/900001");
    expect(mock.calls).toHaveLength(5);
  });
  it("consults the user request budget on every call and does not fetch after a budget refusal", async () => {
    const { checkpoint } = await initial(),
      mock = provider(checkpoint),
      budget = vi.fn(async () => ({ ok: false }));
    await expect(
      readBitcoinHistory(checkpoint, {
        ...deps(mock.fetch),
        requestBudget: budget,
      }),
    ).rejects.toMatchObject({ code: "rate-limit" });
    expect(mock.calls).toHaveLength(0);
    expect(budget).toHaveBeenCalledTimes(1);
  });
  it.each(["budget", "fetch", "body"])(
    "bounds a hung %s operation without waiting for the provider to cooperate",
    async (mode) => {
      const { checkpoint } = await initial();
      vi.useFakeTimers();
      const cancelled = vi.fn(),
        mock = provider(checkpoint, {
          hook: (_path, count) =>
            count === 1 && mode === "fetch"
              ? new Promise<Response>(() => {})
              : count === 1 && mode === "body"
                ? new Response(
                    new ReadableStream({
                      pull() {
                        return new Promise(() => {});
                      },
                      cancel: cancelled,
                    }),
                  )
                : undefined,
        });
      const promise = readBitcoinHistory(checkpoint, {
        ...deps(mock.fetch),
        requestBudget:
          mode === "budget" ? () => new Promise(() => {}) : undefined,
      });
      const assertion = expect(promise).rejects.toMatchObject({
        code: "time-limit",
      });
      await vi.advanceTimersByTimeAsync(6001);
      await assertion;
      if (mode === "body") expect(cancelled).toHaveBeenCalled();
    },
  );
  it("checks the original anchor after a timed-out page with the reserved final request", async () => {
    const { checkpoint } = await initial();
    vi.useFakeTimers();
    const mock = provider(checkpoint, {
      hook: (path) =>
        path.includes("/txs/chain/")
          ? new Promise<Response>(() => {})
          : undefined,
    });
    const promise = readBitcoinHistory(checkpoint, deps(mock.fetch)),
      assertion = expect(promise).rejects.toMatchObject({ code: "time-limit" });
    await vi.advanceTimersByTimeAsync(6001);
    await assertion;
    expect(mock.calls).toHaveLength(5);
    expect(mock.calls.at(-1)?.path).toBe("/block-height/900001");
  });
  it("honors caller aborts, stops subsequent requests and cancels an active body", async () => {
    const { checkpoint } = await initial(),
      abort = new AbortController(),
      cancelled = vi.fn();
    let opened!: () => void;
    const opening = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const mock = provider(checkpoint, {
      hook: (_path, count) =>
        count === 1
          ? new Response(
              new ReadableStream({
                pull() {
                  opened();
                  return new Promise(() => {});
                },
                cancel: cancelled,
              }),
            )
          : undefined,
    });
    const promise = readBitcoinHistory(checkpoint, {
        ...deps(mock.fetch),
        signal: abort.signal,
      }),
      assertion = expect(promise).rejects.toMatchObject({ code: "aborted" });
    await opening;
    abort.abort();
    await assertion;
    expect(cancelled).toHaveBeenCalled();
    expect(mock.calls).toHaveLength(1);
  });
  it("rejects clocks that move backwards or reach the 30-second deadline", async () => {
    const { checkpoint } = await initial();
    for (const offset of [-1, 30000]) {
      let time = NOW + 1000;
      const mock = provider(checkpoint, {
        hook: () => {
          time = NOW + 1000 + offset;
          return undefined;
        },
      });
      await expect(
        readBitcoinHistory(
          checkpoint,
          deps(mock.fetch, () => time),
        ),
      ).rejects.toMatchObject({ code: "time-limit" });
    }
  });
});

describe("collection merge and complete download boundaries", () => {
  async function pair() {
    const first = await initial(),
      mock = provider(first.checkpoint, { rows: page(26, 1) });
    return {
      ...first,
      next: signed(
        await readBitcoinHistory(first.checkpoint, deps(mock.fetch)),
      ),
    };
  }
  it.each([
    "owner",
    "address",
    "brand",
    "chain",
    "anchor",
    "cursor",
    "round-gap",
    "duplicate",
    "same-block-conflict",
    "foreign-script",
    "mempool-overlap",
    "time-overlap",
    "ttl-change",
  ])(
    "refuses a %s merge and leaves the previous collection unchanged",
    async (mode) => {
      const { collection, next } = await pair(),
        original = JSON.stringify(collection);
      if (mode === "owner") next.scope.ownerId = OTHER_OWNER;
      if (mode === "address")
        next.scope.address = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
      if (mode === "brand") next.scope.brand = "metamask";
      if (mode === "chain") next.progress.chain = "b".repeat(32);
      if (mode === "anchor") next.anchor.hash = hash(101);
      if (mode === "cursor") next.page.cursor = hash(24);
      if (mode === "round-gap") {
        next.progress.round = 3;
        next.progress.previousCount = 50;
        next.progress.totalCount = 51;
      }
      if (mode === "duplicate")
        next.page.transactions[0] = collection.confirmedTransactions[0];
      if (mode === "same-block-conflict")
        next.page.transactions[0].status.blockHash = hash(98);
      if (mode === "foreign-script")
        next.page.transactions[0].legs[0].scriptpubkey = OTHER_SCRIPT;
      if (mode === "mempool-overlap")
        next.page.transactions[0] = nextRowId(next.page.transactions[0], 9000);
      if (mode === "time-overlap")
        next.page.fetchedAt = new Date(NOW - 1).toISOString();
      if (mode === "ttl-change") {
        next.progress.startedAt++;
        next.progress.expiresAt++;
      }
      expect(() => mergeBitcoinHistory(collection, next)).toThrow();
      expect(JSON.stringify(collection)).toBe(original);
    },
  );
  it("allows a new run only through a fresh initial batch and never replays after provider-end", async () => {
    const { collection, batch, next } = await pair(),
      done = mergeBitcoinHistory(collection, next);
    expect(() => mergeBitcoinHistory(done, next)).toThrow();
    expect(() => mergeBitcoinHistory(collection, batch)).toThrow();
    expect(mergeBitcoinHistory(null, batch).confirmedTransactions).toHaveLength(
      25,
    );
    expect(() => mergeBitcoinHistory(null, next)).toThrow();
  });
  it("exports every confirmed row and initial mempool with exact text/metadata, without any continuation token", async () => {
    const { collection, next } = await pair(),
      merged = mergeBitcoinHistory(collection, next);
    const json = JSON.parse(bitcoinHistoryJson(merged)),
      csv = Papa.parse<string[]>(bitcoinHistoryCsv(merged)).data;
    expect(json.confirmedTransactions).toHaveLength(26);
    expect(json.progress).not.toHaveProperty("continuation");
    expect(json.snapshot.holdings.chainStats.funded_txo_sum).toBe(
      "9007199254740993123",
    );
    expect(csv.filter((row) => row[1] === "confirmed")).toHaveLength(26);
    expect(csv.filter((row) => row[1] === "initial-mempool")).toHaveLength(1);
    expect(csv.find((row) => row[1] === "confirmed")).toMatchObject({
      2: "'3000",
      3: "'10000",
      4: "'-7000",
      5: "'500",
    });
    for (const exported of [
      bitcoinHistoryJson(collection),
      bitcoinHistoryCsv(collection),
    ]) {
      expect(exported).not.toContain(collection.progress.continuation);
      expect(exported).not.toContain("continuation");
      expect(exported).toContain("whole-transaction-not-allocated");
      expect(exported).toContain("not-performed");
    }
  });
  it.each([
    "empty-pages",
    "page-count",
    "last-cursor",
    "amount",
    "source-id",
    "progress",
  ])(
    "fails a malformed %s collection at both export boundaries",
    async (mode) => {
      const { collection } = await initial(),
        bad = structuredClone(collection);
      if (mode === "empty-pages") bad.pages = [];
      if (mode === "page-count") bad.pages[0].count--;
      if (mode === "last-cursor") bad.pages[0].lastTxid = hash(24);
      if (mode === "amount") bad.confirmedTransactions[0].netSats = "-6000";
      if (mode === "source-id")
        bad.confirmedTransactions[0].legs[0].sourceId = "bitcoin:wrong";
      if (mode === "progress") bad.progress.totalCount--;
      expect(bitcoinHistoryCollectionSchema.safeParse(bad).success).toBe(false);
      expect(() => bitcoinHistoryJson(bad)).toThrow();
      expect(() => bitcoinHistoryCsv(bad)).toThrow();
    },
  );
  it("bounds the encoded collection while permitting all 40 small pages and never mutates on overflow", async () => {
    const first = await initial();
    let c = first.collection;
    for (let round = 2; round <= 40; round++) {
      const rows = Array.from({ length: 25 }, (_, i) =>
        nextRowId(
          first.collection.confirmedTransactions[0],
          (round - 1) * 25 + i + 1,
        ),
      );
      const batch: BitcoinHistoryBatch = {
        snapshot: null,
        scope,
        anchor: first.batch.anchor,
        page: {
          cursor: c.confirmedTransactions.at(-1)!.txid,
          transactions: rows,
          fetchedAt: new Date(NOW + round * 1000).toISOString(),
          requests: 5,
          responseBytes: 10000,
          durationMs: 0,
        },
        progress: {
          ...c.progress,
          round,
          previousCount: (round - 1) * 25,
          totalCount: round * 25,
          state: round === 40 ? "limit" : "more",
          continuation: round === 40 ? null : "server-verified-synthetic",
        },
      };
      c = mergeBitcoinHistory(c, batch);
    }
    expect(c.confirmedTransactions).toHaveLength(1000);
    expect(c.pages).toHaveLength(40);
    const large = structuredClone(c),
      source = first.collection.confirmedTransactions[0];
    for (let i = 25; i < large.confirmedTransactions.length; i++) {
      const row = large.confirmedTransactions[i];
      // 99 matched outputs are individually valid; the collection byte bound,
      // rather than a per-record schema failure, prevents browser memory growth.
      row.legs = [
        row.legs[0],
        ...Array.from({ length: 99 }, (_, index) => ({
          ...source.legs[1],
          index,
          sourceId: `bitcoin:${row.txid}:output:${index}`,
          valueSats: index === 0 ? "3000" : "0",
        })),
      ];
      row.rawOutputCount = 99;
    }
    expect(
      new TextEncoder().encode(JSON.stringify(large)).byteLength,
    ).toBeGreaterThan(LIMITS.maxCollectionBytes);
    expect(bitcoinHistoryCollectionSchema.safeParse(large).success).toBe(false);
    expect(bitcoinHistoryCollectionSchema.safeParse(c).success).toBe(true);
  });
});
