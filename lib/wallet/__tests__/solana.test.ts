import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readSolanaWalletSource,
  SolanaWalletReadError,
} from "../solana.server";
import {
  SOLANA_MAINNET_GENESIS,
  SOLANA_RPC_URL,
  SOLANA_SOURCE_LIMITS,
  isSolanaBase58Bytes,
  solanaWalletRequestSchema,
  solanaWalletResultSchema,
  solanaWalletSourceJson,
} from "../solana";
import { SOLANA_DEX_PROGRAMS, SOLANA_TOKEN_PROGRAMS } from "../solana-programs";

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ ok: true })),
  getWalletRequestRateLimit: vi.fn(() => ({})),
}));
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER_OWNER = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-09-09T14:00:00.000Z");
const HUGE = "__EXACT_U64__";
const U64 = "18446744073709551615";
const RAY = SOLANA_DEX_PROGRAMS[0].programId;
const CPMM = SOLANA_DEX_PROGRAMS[1].programId;
const METEORA = SOLANA_DEX_PROGRAMS[3].programId;
const ORCA = SOLANA_DEX_PROGRAMS[4].programId;
function base58(n: number, bytes = 32): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const buffer = Buffer.alloc(bytes, 0);
  buffer.writeUInt32BE(n, bytes - 4);
  let value = BigInt(`0x${buffer.toString("hex")}`),
    encoded = "";
  while (value > 0n) {
    encoded = alphabet[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  let leading = 0;
  for (const byte of buffer) {
    if (byte !== 0) break;
    leading++;
  }
  return "1".repeat(leading) + encoded;
}
const WALLET = base58(42),
  OTHER = base58(43),
  MINT = base58(44);
const request = { ownerId: OWNER, address: WALLET };
const sig = (n = 1) => base58(n, 64);
function signatureRow(n = 1, err: unknown = null) {
  return {
    signature: sig(n),
    slot: 1000 - n,
    blockTime: 1788962400 - n,
    err,
    memo: null,
    confirmationStatus: "finalized",
  };
}
function token(n = 1, programId: string = SOLANA_TOKEN_PROGRAMS[0]) {
  return {
    pubkey: base58(100 + n),
    account: {
      owner: programId,
      executable: false,
      lamports: 2039280,
      rentEpoch: HUGE,
      data: {
        program:
          programId === SOLANA_TOKEN_PROGRAMS[0]
            ? "spl-token"
            : "spl-token-2022",
        parsed: {
          type: "account",
          info: {
            owner: WALLET,
            mint: MINT,
            state: "initialized",
            tokenAmount: {
              amount: "9007199254740993",
              decimals: 9,
              uiAmount: 9007199.254740993,
              uiAmountString: "9007199.254740993",
            },
          },
        },
      },
    },
  };
}
function transactionRow(n = 1, err: unknown = null) {
  return {
    slot: 1000 - n,
    blockTime: 1788962400 - n,
    version: "legacy" as string | number,
    meta: {
      err,
      fee: 5000 as number | string,
      preBalances: [HUGE, 1],
      postBalances: [HUGE, 1],
      preTokenBalances: [],
      postTokenBalances: [],
      innerInstructions: [] as unknown[],
      loadedAddresses: { writable: [] as string[], readonly: [] as string[] },
      logMessages: [`Program ${RAY} invoke [1]`, `Program ${RAY} success`] as
        | string[]
        | null,
    },
    transaction: {
      signatures: [sig(n)],
      message: {
        accountKeys: [WALLET, RAY],
        recentBlockhash: base58(55),
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 1,
        },
        instructions: [{ programIdIndex: 1, accounts: [0], data: "1" }],
        addressTableLookups: [] as unknown[],
      },
    },
  };
}
type RpcRequest = { id: string; method: string; params: unknown[] };
type Fixture = {
  genesis?: string;
  balance?: unknown;
  classic?: unknown[];
  token2022?: unknown[];
  signatures?: unknown[];
  tx?: unknown;
  override?: (call: RpcRequest, index: number) => Response | undefined;
};
function jsonResponse(call: RpcRequest, result: unknown) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: call.id, result }).replaceAll(
      `"${HUGE}"`,
      U64,
    ),
    { headers: { "Content-Type": "application/json" } },
  );
}
function fixture(options: Fixture = {}) {
  const calls: RpcRequest[] = [];
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe(SOLANA_RPC_URL);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.cache).toBe("no-store");
      expect(init?.credentials).toBe("omit");
      expect(init?.headers).toEqual({
        "Content-Type": "application/json",
        Accept: "application/json",
      });
      const call = JSON.parse(String(init?.body)) as RpcRequest;
      calls.push(call);
      const overridden = options.override?.(call, calls.length);
      if (overridden) return overridden;
      const tokenProgram = (
        call.params[1] as { programId?: string } | undefined
      )?.programId;
      const values: Record<string, unknown> = {
        getGenesisHash: options.genesis ?? SOLANA_MAINNET_GENESIS,
        getBalance: { context: { slot: 1001 }, value: options.balance ?? 0 },
        getTokenAccountsByOwner: {
          context: {
            slot: tokenProgram === SOLANA_TOKEN_PROGRAMS[0] ? 1002 : 1003,
          },
          value:
            tokenProgram === SOLANA_TOKEN_PROGRAMS[0]
              ? (options.classic ?? [])
              : (options.token2022 ?? []),
        },
        getSignaturesForAddress: options.signatures ?? [],
        getTransaction:
          options.tx === undefined ? transactionRow() : options.tx,
      };
      return jsonResponse(call, values[call.method]);
    },
  );
  const requestBudget = vi.fn(async () => ({ ok: true }));
  const dependencies = {
    fetch: fetcher as typeof fetch,
    requestBudget,
    now: () => NOW,
  };
  return {
    calls,
    fetcher,
    dependencies,
    requestBudget,
    read: () => readSolanaWalletSource(request, dependencies),
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Solana public address and output boundaries", () => {
  it("checks exact decoded byte length without assuming curve membership", () => {
    expect(isSolanaBase58Bytes("1".repeat(32), 32)).toBe(true);
    expect(isSolanaBase58Bytes(WALLET, 32)).toBe(true);
    expect(isSolanaBase58Bytes(sig(), 64)).toBe(true);
    expect(isSolanaBase58Bytes(sig(), 32)).toBe(false);
    for (const row of SOLANA_DEX_PROGRAMS)
      expect(isSolanaBase58Bytes(row.programId, 32)).toBe(true);
    for (const id of SOLANA_TOKEN_PROGRAMS)
      expect(isSolanaBase58Bytes(id, 32)).toBe(true);
    for (const value of [
      "",
      "1".repeat(31),
      "1".repeat(33),
      `${WALLET} `,
      "0".repeat(32),
      "O".repeat(32),
      "z".repeat(44),
      `https://${WALLET}`,
      "1".repeat(128),
    ])
      expect(isSolanaBase58Bytes(value, 32)).toBe(false);
  });
  it.each([
    { ...request, ownerId: "" },
    { ...request, address: "private key" },
    { ...request, rpcUrl: "https://attacker.invalid" },
    { ...request, privateKey: "secret" },
    { ...request, method: "sendTransaction" },
    { ...request, address: "1".repeat(33) },
  ])(
    "rejects invalid account scope before any network call: %j",
    async (value) => {
      const f = fixture();
      await expect(
        readSolanaWalletSource(value, f.dependencies),
      ).rejects.toMatchObject({ code: "input" });
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.requestBudget).not.toHaveBeenCalled();
    },
  );
  it("returns an explicitly incomplete and non-atomic empty source snapshot", async () => {
    const f = fixture();
    const result = await f.read();
    expect(result).toMatchObject({
      ownerId: OWNER,
      address: WALLET,
      nativeBalance: { lamports: "0", slot: "1001", decimals: 9 },
      tokenAccounts: [],
      signatures: [],
      transactions: [],
      incomplete: true,
      taxImport: false,
      valuation: null,
      snapshotConsistency: "non-atomic",
      coverage: "bounded-recent",
      signaturesStatus: "received",
    });
    expect(result.tokenAccountScopes.map((v) => v.slot)).toEqual([
      "1002",
      "1003",
    ]);
    expect(result.counts).toMatchObject({
      requestsMade: 5,
      signaturesReceived: 0,
      transactionsIncluded: 0,
    });
    expect(result.issues).toEqual([]);
    expect(solanaWalletResultSchema.safeParse(result).success).toBe(true);
    expect(JSON.parse(solanaWalletSourceJson(result))).toEqual(result);
    expect(solanaWalletRequestSchema.safeParse(request).success).toBe(true);
  });
  it("binds result fingerprints to both the authenticated owner and public address", async () => {
    const f = fixture();
    const a = await f.read();
    const b = await readSolanaWalletSource(
      { ...request, ownerId: OTHER_OWNER },
      f.dependencies,
    );
    const c = await readSolanaWalletSource(
      { ...request, address: OTHER },
      f.dependencies,
    );
    expect(
      new Set([a.scopeFingerprint, b.scopeFingerprint, c.scopeFingerprint])
        .size,
    ).toBe(3);
    expect(b.ownerId).toBe(OTHER_OWNER);
    expect(c.address).toBe(OTHER);
  });
  it("sends only the fixed read allowlist, finalized commitment and validated account-derived signatures", async () => {
    const f = fixture({ signatures: [signatureRow()] });
    await f.read();
    expect(f.calls.map((v) => v.method)).toEqual([
      "getGenesisHash",
      "getBalance",
      "getTokenAccountsByOwner",
      "getTokenAccountsByOwner",
      "getSignaturesForAddress",
      "getTransaction",
    ]);
    expect(f.calls[0].params).toEqual([]);
    expect(f.calls[1].params).toEqual([WALLET, { commitment: "finalized" }]);
    expect(f.calls[2].params).toEqual([
      WALLET,
      { programId: SOLANA_TOKEN_PROGRAMS[0] },
      { commitment: "finalized", encoding: "jsonParsed" },
    ]);
    expect(f.calls[3].params).toEqual([
      WALLET,
      { programId: SOLANA_TOKEN_PROGRAMS[1] },
      { commitment: "finalized", encoding: "jsonParsed" },
    ]);
    expect(f.calls[4].params).toEqual([
      WALLET,
      { commitment: "finalized", limit: 10 },
    ]);
    expect(f.calls[5].params).toEqual([
      sig(),
      {
        commitment: "finalized",
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      },
    ]);
    expect(f.requestBudget).toHaveBeenCalledTimes(6);
  });
});

describe("source quantities, invocation evidence and transaction identity", () => {
  it("preserves unsafe JSON integers and raw numeric-token provenance losslessly", async () => {
    const tx = transactionRow();
    tx.meta.fee = HUGE;
    const f = fixture({
      balance: HUGE,
      classic: [token(1), token(2)],
      token2022: [token(3, SOLANA_TOKEN_PROGRAMS[1])],
      signatures: [signatureRow()],
      tx,
    });
    const result = await f.read();
    expect(result.nativeBalance?.lamports).toBe(U64);
    expect(JSON.parse(result.nativeBalance!.rawJson).value).toBe(U64);
    expect(result.nativeBalance?.jsonNumberPaths).toContain("/value");
    expect(result.tokenAccounts.map((v) => v.amount)).toEqual(
      Array(3).fill("9007199254740993"),
    );
    expect(result.tokenAccounts[0]).toMatchObject({
      mint: MINT,
      symbol: null,
      name: null,
      valuation: null,
      decimals: 9,
    });
    expect(result.tokenAccounts[0].tokenAccount).not.toBe(
      result.tokenAccounts[1].tokenAccount,
    );
    expect(result.transactions[0].feeLamports).toBe(U64);
    expect(result.transactions[0].preBalances?.[0]).toBe(U64);
    expect(JSON.parse(result.transactions[0].rawJson).meta.fee).toBe(U64);
    expect(result.transactions[0].jsonNumberPaths).toContain(
      "/meta/preBalances/0",
    );
  });
  it("retains Token-2022 extension evidence without inventing spendable balances", async () => {
    const row = token(1, SOLANA_TOKEN_PROGRAMS[1]);
    Object.assign(row.account.data.parsed.info, {
      extensions: [
        {
          extension: "transferFeeAmount",
          state: { withheldAmount: "1234567890123456789" },
        },
      ],
    });
    const result = await fixture({ token2022: [row] }).read();
    expect(result.tokenAccounts[0].amount).toBe("9007199254740993");
    expect(result.tokenAccounts[0].rawJson).toContain("1234567890123456789");
    expect(result.tokenAccounts[0].valuation).toBeNull();
  });
  it("groups multiple programs from one protocol and multiple protocols in one transaction", async () => {
    const tx = transactionRow();
    tx.transaction.message.accountKeys.push(CPMM, METEORA);
    tx.transaction.message.instructions.push(
      { programIdIndex: 2, accounts: [0], data: "1" },
      { programIdIndex: 3, accounts: [0], data: "1" },
    );
    tx.meta.preBalances.push(1, 1);
    tx.meta.postBalances.push(1, 1);
    tx.meta.logMessages = [
      `Program ${RAY} invoke [1]`,
      `Program ${CPMM} invoke [1]`,
      `Program ${RAY} invoke [2]`,
      `Program ${METEORA} invoke [1]`,
    ];
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].protocolInvocations).toEqual([
      {
        protocolId: "raydium",
        classification: "program-invocation",
        evidence: "runtime-invoke-log-and-instruction-reference",
        economicValidation: "unverified",
        programIds: [RAY, CPMM],
        logIndexes: [0, 1, 2],
      },
      {
        protocolId: "meteora",
        classification: "program-invocation",
        evidence: "runtime-invoke-log-and-instruction-reference",
        economicValidation: "unverified",
        programIds: [METEORA],
        logIndexes: [3],
      },
    ]);
  });
  it("uses writable then readonly loaded addresses to bind a versioned transaction and inner program call", async () => {
    const tx = transactionRow();
    tx.version = 0;
    tx.transaction.message.accountKeys = [OTHER];
    tx.transaction.message.instructions = [
      { programIdIndex: 2, accounts: [1], data: "1" },
    ];
    tx.transaction.message.addressTableLookups = [
      { accountKey: base58(88), writableIndexes: [0], readonlyIndexes: [1] },
    ];
    tx.meta.loadedAddresses = { writable: [WALLET], readonly: [ORCA] };
    tx.meta.preBalances = [HUGE, 1, 1];
    tx.meta.postBalances = [HUGE, 1, 1];
    tx.meta.innerInstructions = [
      {
        index: 0,
        instructions: [{ programIdIndex: 2, accounts: [1], data: "1" }],
      },
    ];
    tx.meta.logMessages = [
      `Program ${ORCA} invoke [1]`,
      `Program ${ORCA} invoke [2]`,
    ];
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions[0]).toMatchObject({
      version: 0,
      feePayer: OTHER,
      accountKeys: [OTHER, WALLET, ORCA],
      protocolInvocations: [
        { protocolId: "orca", programIds: [ORCA], logIndexes: [0, 1] },
      ],
    });
  });
  it("retains failed transactions and their actual fee, without a swap or tax claim", async () => {
    const err = { InstructionError: [0, { Custom: 6001 }] };
    const tx = transactionRow(1, err);
    tx.meta.logMessages = [
      `Program ${RAY} invoke [1]`,
      `Program ${RAY} failed: custom program error: 0x1771`,
    ];
    const result = await fixture({
      signatures: [signatureRow(1, err)],
      tx,
    }).read();
    expect(result.transactions[0]).toMatchObject({
      executionStatus: "failed",
      feeLamports: "5000",
      valuation: null,
      taxImport: false,
      protocolInvocations: [
        {
          classification: "program-invocation",
          economicValidation: "unverified",
        },
      ],
    });
    expect(result.transactions[0].rawJson).toContain("6001");
  });
  it("does not classify account-key presence or spoofed user logs as program invocation", async () => {
    const tx = transactionRow();
    tx.transaction.message.accountKeys.push(METEORA);
    tx.meta.preBalances.push(1);
    tx.meta.postBalances.push(1);
    tx.meta.logMessages = [
      `Program log: Program ${RAY} invoke [1]`,
      `Program ${METEORA} invoke [1]`,
    ];
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions[0].protocolInvocations).toEqual([]);
  });
  it("keeps instructions as raw evidence when runtime logs are absent", async () => {
    const tx = transactionRow();
    tx.meta.logMessages = null;
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions[0]).toMatchObject({
      protocolDetection: "logs-unavailable",
      protocolInvocations: [],
    });
    expect(
      JSON.parse(result.transactions[0].rawJson).transaction.message
        .instructions,
    ).toHaveLength(1);
  });
  it("keeps unknown metadata unknown instead of guessing success or zero fees", async () => {
    const tx = { ...transactionRow(), meta: null };
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions[0]).toMatchObject({
      executionStatus: "unknown",
      feeLamports: null,
      preBalances: null,
      postBalances: null,
      protocolInvocations: [],
    });
  });
  it.each([
    "wrong-account",
    "wrong-signature",
    "wrong-slot",
    "wrong-error",
    "wrong-balance-length",
    "unresolved-lookup",
    "invalid-program-index",
  ])("omits unbound or inconsistent transaction evidence: %s", async (mode) => {
    const tx = transactionRow();
    if (mode === "wrong-account") tx.transaction.message.accountKeys[0] = OTHER;
    if (mode === "wrong-signature") tx.transaction.signatures = [sig(2)];
    if (mode === "wrong-slot") tx.slot = 1234;
    if (mode === "wrong-error") tx.meta.err = { AccountNotFound: true };
    if (mode === "wrong-balance-length") tx.meta.preBalances = [];
    if (mode === "unresolved-lookup") {
      tx.version = 0;
      tx.transaction.message.addressTableLookups = [{}];
      Reflect.deleteProperty(tx.meta, "loadedAddresses");
    }
    if (mode === "invalid-program-index")
      tx.transaction.message.instructions[0].programIdIndex = 99;
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions).toEqual([]);
    expect(result.issues).toContainEqual({
      stage: "transaction",
      code: "invalid-response",
      signature: sig(),
    });
    expect(result.counts.transactionDetailsOmitted).toBe(1);
  });
  it("returns unsupported future transaction versions as a typed partial issue", async () => {
    const tx = transactionRow();
    tx.version = 1;
    const result = await fixture({ signatures: [signatureRow()], tx }).read();
    expect(result.transactions).toEqual([]);
    expect(result.issues[0].code).toBe("unsupported-version");
  });
});

describe("bounded collection and public-provider failures", () => {
  it("verifies genesis before any account reads and does not switch providers", async () => {
    const f = fixture({
      genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    });
    await expect(f.read()).rejects.toMatchObject({ code: "network-mismatch" });
    expect(f.calls).toHaveLength(1);
  });
  it("reads at most 10 recent signatures and 5 detailed transactions", async () => {
    const f = fixture({
      signatures: Array.from({ length: 10 }, (_, i) => signatureRow(i + 1)),
      override(call) {
        if (call.method === "getTransaction") {
          const n = Array.from({ length: 10 }, (_, i) => i + 1).find(
            (i) => sig(i) === call.params[0],
          )!;
          return jsonResponse(call, transactionRow(n));
        }
      },
    });
    const result = await f.read();
    expect(f.calls).toHaveLength(10);
    expect(result.transactions).toHaveLength(5);
    expect(result.counts).toMatchObject({
      transactionsAttempted: 5,
      transactionDetailsOmitted: 5,
      signaturesIncluded: 10,
      requestsMade: 10,
    });
    expect(result.truncation).toEqual({
      tokenAccounts: false,
      signatures: true,
      transactionDetails: true,
    });
    expect(result.incomplete).toBe(true);
  });
  it("caps provider-overreturned signatures without following arbitrary additional signatures", async () => {
    const f = fixture({
      signatures: Array.from({ length: 12 }, (_, i) => signatureRow(i + 1)),
      tx: null,
    });
    const result = await f.read();
    expect(result.counts).toMatchObject({
      signaturesReceived: 12,
      signaturesIncluded: 10,
      transactionsAttempted: 5,
    });
    expect(f.calls.filter((v) => v.method === "getTransaction")).toHaveLength(
      5,
    );
  });
  it("limits token accounts to 50 per program and exposes omitted counts", async () => {
    const result = await fixture({
      classic: Array.from({ length: 53 }, (_, i) => token(i)),
    }).read();
    expect(result.tokenAccounts).toHaveLength(50);
    expect(result.tokenAccountScopes[0]).toMatchObject({
      status: "truncated",
      received: 53,
      included: 50,
      omitted: 3,
    });
    expect(result.truncation.tokenAccounts).toBe(true);
  });
  it.each(["owner", "program", "duplicate"])(
    "does not return invalid token account ownership: %s",
    async (mode) => {
      const row = token();
      if (mode === "owner") row.account.data.parsed.info.owner = OTHER;
      if (mode === "program") row.account.owner = SOLANA_TOKEN_PROGRAMS[1];
      const result = await fixture({
        classic: mode === "duplicate" ? [row, row] : [row],
      }).read();
      expect(result.tokenAccounts).toEqual([]);
      expect(result.tokenAccountScopes[0].status).toBe("unavailable");
      expect(result.issues[0]).toMatchObject({
        stage: "token-accounts",
        code: "invalid-response",
      });
    },
  );
  it.each(["duplicate", "unsafe-slot", "non-finalized", "invalid-signature"])(
    "does not fetch detail for invalid returned signature records: %s",
    async (mode) => {
      const row = signatureRow();
      if (mode === "unsafe-slot") Object.assign(row, { slot: -1 });
      if (mode === "non-finalized") row.confirmationStatus = "confirmed";
      if (mode === "invalid-signature")
        row.signature = "http://attacker.invalid";
      const f = fixture({
        signatures: mode === "duplicate" ? [row, row] : [row],
      });
      const result = await f.read();
      expect(result.signaturesStatus).toBe("unavailable");
      expect(result.signatures).toEqual([]);
      expect(f.calls.some((v) => v.method === "getTransaction")).toBe(false);
    },
  );
  it("returns balances when the public provider cannot serve address history", async () => {
    const f = fixture({
      balance: 123,
      override(call) {
        if (call.method === "getSignaturesForAddress")
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: call.id,
              error: {
                code: -32011,
                message: "Transaction history is not available from this node",
              },
            }),
          );
      },
    });
    const result = await f.read();
    expect(result.nativeBalance?.lamports).toBe("123");
    expect(result.signaturesStatus).toBe("unavailable");
    expect(result.issues).toContainEqual({
      stage: "signatures",
      code: "unavailable",
    });
    expect(f.calls).toHaveLength(5);
  });
  it("distinguishes a missing finalized transaction from an empty successful history", async () => {
    const result = await fixture({
      signatures: [signatureRow()],
      tx: null,
    }).read();
    expect(result.signaturesStatus).toBe("received");
    expect(result.signatures).toHaveLength(1);
    expect(result.transactions).toEqual([]);
    expect(result.issues[0]).toMatchObject({ code: "transaction-unavailable" });
  });
  it("sanitizes provider text and does not retry denied requests", async () => {
    const f = fixture({
      override: () =>
        new Response("sensitive provider diagnostic", { status: 403 }),
    });
    const error = await f.read().catch((e) => e);
    expect(error).toBeInstanceOf(SolanaWalletReadError);
    expect(error.code).toBe("unavailable");
    expect(error.message).not.toContain("sensitive");
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it("returns rate limits as a typed error before any denied network call", async () => {
    const f = fixture();
    f.requestBudget.mockResolvedValue({ ok: false });
    await expect(f.read()).rejects.toMatchObject({ code: "rate-limited" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("sanitizes a failing request-budget dependency", async () => {
    const f = fixture();
    f.requestBudget.mockRejectedValue(
      new Error("private infrastructure diagnostic"),
    );
    const error = await f.read().catch((e) => e);
    expect(error).toBeInstanceOf(SolanaWalletReadError);
    expect(error.code).toBe("rate-limited");
    expect(error.message).not.toContain("private");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("enforces the five-second per-request timeout even when fetch ignores abort", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => new Promise<Response>(() => undefined));
    const promise = readSolanaWalletSource(request, {
      fetch: fetcher as typeof fetch,
      requestBudget: async () => ({ ok: true }),
    });
    const assertion = expect(promise).rejects.toMatchObject({
      code: "timeout",
    });
    await vi.advanceTimersByTimeAsync(5001);
    await assertion;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("handles provider HTTP 429 without an automatic fallback", async () => {
    const f = fixture({ override: () => new Response("", { status: 429 }) });
    await expect(f.read()).rejects.toMatchObject({ code: "rate-limited" });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed RPC envelopes and prototype keys", async () => {
    for (const body of [
      '{"jsonrpc":"2.0","id":"other","result":0}',
      '{"jsonrpc":"2.0","id":"solana-source-1","__proto__":{},"result":"x"}',
    ]) {
      const f = fixture({ override: () => new Response(body) });
      await expect(f.read()).rejects.toMatchObject({
        code: "invalid-response",
      });
    }
  });
  it("aborts streamed oversized responses while retaining previous bounded evidence", async () => {
    let cancelled = false;
    const f = fixture({
      balance: 123,
      override(call) {
        if (call.method !== "getSignaturesForAddress") return;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new Uint8Array(SOLANA_SOURCE_LIMITS.responseBytes + 1),
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
        );
      },
    });
    const result = await f.read();
    expect(cancelled).toBe(true);
    expect(result.nativeBalance?.lamports).toBe("123");
    expect(result.issues[0]).toMatchObject({
      stage: "signatures",
      code: "response-limit",
    });
    expect(Buffer.byteLength(solanaWalletSourceJson(result))).toBeLessThan(
      SOLANA_SOURCE_LIMITS.resultBytes,
    );
  });
  it("counts and stops the aggregate provider byte budget", async () => {
    const f = fixture({
      balance: 123,
      override(call) {
        if (call.method !== "getTokenAccountsByOwner") return;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new Uint8Array(SOLANA_SOURCE_LIMITS.providerBytes + 1),
              );
              controller.close();
            },
          }),
        );
      },
    });
    const result = await f.read();
    expect(f.calls).toHaveLength(3);
    expect(result.nativeBalance?.lamports).toBe("123");
    expect(result.counts.providerBytes).toBeGreaterThan(
      SOLANA_SOURCE_LIMITS.providerBytes,
    );
  });
  it("does not wait for uncooperative fetch after an external abort", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(() => new Promise<Response>(() => undefined));
    const promise = readSolanaWalletSource(request, {
      fetch: fetcher as typeof fetch,
      requestBudget: async () => ({ ok: true }),
      signal: controller.signal,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      code: "timeout",
    });
    await Promise.resolve();
    controller.abort();
    await assertion;
  });
  it("enforces the 30-second deadline while preserving earlier evidence", async () => {
    const f = fixture();
    let current = NOW;
    f.fetcher.mockImplementation(async (_url, init) => {
      const call = JSON.parse(String(init?.body)) as RpcRequest;
      if (call.method === "getBalance") current += 30_001;
      return jsonResponse(
        call,
        call.method === "getGenesisHash"
          ? SOLANA_MAINNET_GENESIS
          : { context: { slot: 123 }, value: 0 },
      );
    });
    const result = await readSolanaWalletSource(request, {
      ...f.dependencies,
      now: () => current,
    });
    expect(result.nativeBalance).toBeNull();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(result.issues.every((v) => v.code === "timeout")).toBe(true);
  });
  it.each([-1, "1e8", "18446744073709551616"])(
    "rejects invalid u64 quantities without substituting zero: %s",
    async (balance) => {
      const result = await fixture({ balance }).read();
      expect(result.nativeBalance).toBeNull();
      expect(result.issues[0].code).toBe("invalid-response");
    },
  );
});
