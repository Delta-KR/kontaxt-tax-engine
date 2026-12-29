import { z } from "zod";
import {
  SOLANA_PROGRAMS_VERSION,
  SOLANA_TOKEN_PROGRAMS,
} from "./solana-programs";

export const SOLANA_RPC_URL = "https://api.mainnet.solana.com" as const;
// Historical chain identity is immutable; Solana Labs ClusterType::MainnetBeta:
// https://github.com/solana-labs/solana/blob/master/sdk/src/genesis_config.rs
export const SOLANA_MAINNET_GENESIS =
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" as const;
export const SOLANA_SOURCE_LIMITS = {
  signatures: 10,
  detailedTransactions: 5,
  tokenAccountsPerProgram: 50,
  requests: 10,
  deadlineMs: 30_000,
  requestTimeoutMs: 5_000,
  responseBytes: 1_000_000,
  providerBytes: 4_000_000,
  resultBytes: 2_000_000,
  rawTransactionBytes: 200_000,
  rawTokenAccountBytes: 4_000,
} as const;

/** Canonical base58 bytes, not a curve/ownership check. Off-curve public program
 * addresses are valid read targets too. No seed, private key or signing input. */
export function isSolanaBase58Bytes(
  value: unknown,
  byteLength: 32 | 64,
): value is string {
  if (
    typeof value !== "string" ||
    value.length < byteLength ||
    value.length > (byteLength === 32 ? 44 : 88)
  )
    return false;
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return false;
    n = n * 58n + BigInt(digit);
  }
  let bytes = 0;
  while (n > 0n) {
    bytes++;
    n >>= 8n;
  }
  for (const char of value) {
    if (char !== "1") break;
    bytes++;
  }
  return bytes === byteLength;
}
export const solanaAddressSchema = z
  .string()
  .refine((v) => isSolanaBase58Bytes(v, 32));
const signatureSchema = z.string().refine((v) => isSolanaBase58Bytes(v, 64));
const uint64 = z
  .string()
  .regex(/^(0|[1-9]\d{0,19})$/)
  .refine((v) => BigInt(v) <= 18446744073709551615n);
const int64 = z
  .string()
  .regex(/^-?(0|[1-9]\d{0,18})$/)
  .refine(
    (v) =>
      BigInt(v) >= -9223372036854775808n && BigInt(v) <= 9223372036854775807n,
  );
const count = z.number().int().min(0);
const execution = z.enum(["success", "failed", "unknown"]);
const raw = {
  rawJson: z.string().max(SOLANA_SOURCE_LIMITS.rawTransactionBytes),
  jsonNumberPaths: z.array(z.string().max(512)).max(12_000),
};
export const solanaWalletRequestSchema = z
  .object({ ownerId: z.string().guid(), address: solanaAddressSchema })
  .strict();
export type SolanaWalletRequest = z.infer<typeof solanaWalletRequestSchema>;

const tokenAccountSchema = z
  .object({
    tokenAccount: solanaAddressSchema,
    owner: solanaAddressSchema,
    programId: z.enum(SOLANA_TOKEN_PROGRAMS),
    mint: solanaAddressSchema,
    amount: uint64,
    decimals: z.number().int().min(0).max(255),
    slot: uint64,
    state: z.enum(["initialized", "frozen", "uninitialized"]).nullable(),
    symbol: z.null(),
    name: z.null(),
    valuation: z.null(),
    ...raw,
  })
  .strict();
const signatureRecordSchema = z
  .object({
    signature: signatureSchema,
    slot: uint64,
    blockTime: int64.nullable(),
    executionStatus: execution,
    confirmationStatus: z.literal("finalized"),
    ...raw,
  })
  .strict();
const invocationSchema = z
  .object({
    protocolId: z.enum(["raydium", "meteora", "orca", "pumpswap"]),
    classification: z.literal("program-invocation"),
    evidence: z.literal("runtime-invoke-log-and-instruction-reference"),
    programIds: z.array(solanaAddressSchema).min(1).max(6),
    logIndexes: z.array(count.max(2047)).min(1).max(2048),
    economicValidation: z.literal("unverified"),
  })
  .strict();
const transactionSchema = z
  .object({
    signature: signatureSchema,
    slot: uint64,
    blockTime: int64.nullable(),
    version: z.union([z.literal("legacy"), z.literal(0)]).nullable(),
    executionStatus: execution,
    feeLamports: uint64.nullable(),
    feePayer: solanaAddressSchema,
    accountKeys: z.array(solanaAddressSchema).min(1).max(256),
    preBalances: z.array(uint64).max(256).nullable(),
    postBalances: z.array(uint64).max(256).nullable(),
    protocolInvocations: z.array(invocationSchema).max(4),
    protocolDetection: z.enum(["runtime-logs", "logs-unavailable"]),
    valuation: z.null(),
    taxImport: z.literal(false),
    ...raw,
  })
  .strict();
const tokenScopeSchema = z
  .object({
    programId: z.enum(SOLANA_TOKEN_PROGRAMS),
    slot: uint64.nullable(),
    status: z.enum(["received", "truncated", "unavailable"]),
    received: count.max(2000).nullable(),
    included: count.max(50),
    omitted: count.max(2000).nullable(),
  })
  .strict();
export const solanaWalletIssueCodeSchema = z.enum([
  "input",
  "invalid-response",
  "unavailable",
  "rate-limited",
  "timeout",
  "response-limit",
  "request-limit",
  "network-mismatch",
  "unsupported-version",
  "record-limit",
  "transaction-unavailable",
]);
export type SolanaWalletIssueCode = z.infer<typeof solanaWalletIssueCodeSchema>;
export const solanaWalletResultSchema = z
  .object({
    ownerId: z.string().guid(),
    address: solanaAddressSchema,
    scopeFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.literal("solana-public-rpc"),
    provider: z.literal(SOLANA_RPC_URL),
    network: z.literal("mainnet"),
    genesisHash: z.literal(SOLANA_MAINNET_GENESIS),
    adapterVersion: z.literal(SOLANA_PROGRAMS_VERSION),
    commitment: z.literal("finalized"),
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime(),
    snapshotConsistency: z.literal("non-atomic"),
    coverage: z.literal("bounded-recent"),
    historyAddressScope: z.literal("queried-address-account-keys-only"),
    verification: z.literal("single-provider-no-independent-inclusion-proof"),
    incomplete: z.literal(true),
    taxImport: z.literal(false),
    valuation: z.null(),
    nativeBalance: z
      .object({
        lamports: uint64,
        decimals: z.literal(9),
        symbol: z.literal("SOL"),
        slot: uint64,
        valuation: z.null(),
        ...raw,
      })
      .strict()
      .nullable(),
    tokenAccounts: z.array(tokenAccountSchema).max(100),
    tokenAccountScopes: z.array(tokenScopeSchema).length(2),
    signatures: z.array(signatureRecordSchema).max(10),
    signaturesStatus: z.enum(["received", "unavailable"]),
    transactions: z.array(transactionSchema).max(5),
    counts: z
      .object({
        signaturesReceived: count.max(1000).nullable(),
        signaturesIncluded: count.max(10),
        transactionsAttempted: count.max(5),
        transactionsIncluded: count.max(5),
        transactionDetailsOmitted: count.max(10),
        requestsMade: count.max(10),
        // Includes the final network chunk which crossed the streaming byte budget.
        providerBytes: count.max(Number.MAX_SAFE_INTEGER),
      })
      .strict(),
    truncation: z
      .object({
        tokenAccounts: z.boolean(),
        signatures: z.boolean(),
        transactionDetails: z.boolean(),
      })
      .strict(),
    issues: z
      .array(
        z
          .object({
            stage: z.enum([
              "native-balance",
              "token-accounts",
              "signatures",
              "transaction",
            ]),
            code: solanaWalletIssueCodeSchema,
            programId: z.enum(SOLANA_TOKEN_PROGRAMS).optional(),
            signature: signatureSchema.optional(),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();
export type SolanaWalletResult = z.infer<typeof solanaWalletResultSchema>;
export type SolanaWalletTransaction =
  SolanaWalletResult["transactions"][number];
export type SolanaWalletActionResult =
  | { ok: true; result: SolanaWalletResult }
  | { ok: false; code: SolanaWalletIssueCode; message: string };

/** Source export only; JSON numbers in rawJson are exact source-token strings
 * and their JSON pointer paths distinguish them from original JSON strings. */
export function solanaWalletSourceJson(result: SolanaWalletResult): string {
  const parsed = solanaWalletResultSchema.parse(result);
  const text = JSON.stringify(parsed);
  if (
    new TextEncoder().encode(text).byteLength > SOLANA_SOURCE_LIMITS.resultBytes
  )
    throw new Error("Solana source export exceeds limit");
  return text;
}
