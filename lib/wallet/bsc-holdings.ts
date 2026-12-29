import { z } from "zod";
// Wallet choice is a label, not an SDK connection or proof of address ownership.
const brandSchema = z.enum([
  "metamask",
  "bitget-wallet",
  "binance-wallet",
  "exodus",
  "trust-wallet",
  "rabby",
  "coinbase-wallet",
  "ledger",
  "trezor",
  "other",
]);

/** Fixed anonymous public RPC. No request accepts a provider URL or credentials. */
export const BSC_HOLDINGS_NETWORK = {
  name: "BNB Smart Chain",
  chainId: 56,
  rpcUrl: "https://bsc-rpc.publicnode.com",
} as const;
export const BSC_HOLDINGS_DOCS = [
  "https://bsc.publicnode.com/",
  "https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/bsc-api-list/",
  "https://ethereum.org/en/developers/docs/apis/json-rpc/",
  "https://eips.ethereum.org/EIPS/eip-1898",
  "https://eips.ethereum.org/EIPS/eip-20",
] as const;
const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
const hashSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
const uintSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,77})$/)
  .refine(
    (value) => /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n,
  );
const quantitySchema = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/);
const wordSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
const labelSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => !/\p{C}/u.test(value));

export const BSC_HOLDINGS_LIMITS = {
  maxTokens: 18,
  maxLogicalRpcRequests: 40,
  maxHttpRequests: 21,
  maxDurationMs: 30_000,
  maxResponseBytes: 512_000,
  maxTotalBytes: 2_000_000,
  maxSnapshotAgeMs: 3_600_000,
} as const;
export const BSC_HOLDINGS_NOTICE =
  "확정 블록 시점의 BNB와 직접 입력한 토큰 계약 최대 18개를 확인해요. 입력하지 않은 토큰·NFT·예치 자산은 찾지 않아요. 빈 토큰 목록은 BNB만 요청했다는 뜻이에요. 원화 평가액과 세금 계산에는 반영하지 않아요.";

export const bscHoldingsRequestSchema = z
  .object({
    ownerId: z.string().guid(),
    brand: brandSchema,
    network: z.literal("bsc"),
    address: z
      .string()
      .trim()
      .regex(/^0x[0-9a-fA-F]{40}$/)
      .transform((value) => value.toLowerCase()),
    tokenContracts: z
      .array(
        z
          .string()
          .trim()
          .regex(/^0x[0-9a-fA-F]{40}$/)
          .transform((value) => value.toLowerCase())
          .refine((value) => !/^0x0{40}$/.test(value)),
      )
      .max(BSC_HOLDINGS_LIMITS.maxTokens)
      .refine((values) => new Set(values).size === values.length),
  })
  .strict();
export type BscHoldingsRequest = z.infer<typeof bscHoldingsRequestSchema>;

/** The inputs are decimal integer text and uint8 metadata; no floating point. */
export function formatBscHoldingAmount(
  rawAmount: string,
  decimals: number,
): string {
  uintSchema.parse(rawAmount);
  z.number().int().min(0).max(255).parse(decimals);
  if (decimals === 0) return rawAmount;
  const digits = rawAmount.padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction
    ? `${digits.slice(0, -decimals)}.${fraction}`
    : digits.slice(0, -decimals);
}

const balanceIssueSchema = z.enum([
  "rpc-error",
  "invalid-response",
  "provider-unavailable",
  "rate-limit",
  "time-limit",
  "byte-limit",
  "request-limit",
]);
export type BscHoldingIssue = z.infer<typeof balanceIssueSchema>;
export const bscHoldingAssetSchema = z
  .object({
    assetId: z.string().max(90),
    kind: z.enum(["native", "token-contract"]),
    contract: addressSchema.nullable(),
    symbol: labelSchema.nullable(),
    name: labelSchema.nullable(),
    rawAmount: uintSchema.nullable(),
    decimals: z.number().int().min(0).max(255).nullable(),
    amount: z
      .string()
      .regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/)
      .max(335)
      .nullable(),
    balanceStatus: z.enum(["rpc-confirmed", "unavailable"]),
    metadataStatus: z.enum(["network-native", "rpc-decimals", "unavailable"]),
    labelSource: z.enum(["network", "unavailable"]),
    balanceIssue: balanceIssueSchema.nullable(),
    metadataIssue: balanceIssueSchema.nullable(),
    raw: z
      .object({
        balanceHex: z.string().max(66).nullable(),
        decimalsHex: wordSchema.nullable(),
      })
      .strict(),
  })
  .strict()
  .superRefine((asset, ctx) => {
    const issue = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent holding evidence",
      });
    if (
      (asset.rawAmount !== null &&
        !uintSchema.safeParse(asset.rawAmount).success) ||
      (asset.decimals !== null &&
        (!Number.isInteger(asset.decimals) ||
          asset.decimals < 0 ||
          asset.decimals > 255)) ||
      (asset.raw.decimalsHex !== null &&
        !wordSchema.safeParse(asset.raw.decimalsHex).success)
    ) {
      issue();
      return;
    }
    if (
      (asset.rawAmount !== null) !==
        (asset.balanceStatus === "rpc-confirmed") ||
      (asset.balanceIssue === null) !==
        (asset.balanceStatus === "rpc-confirmed") ||
      (asset.decimals !== null) !== (asset.metadataStatus !== "unavailable") ||
      (asset.metadataIssue === null) !==
        (asset.metadataStatus !== "unavailable")
    )
      issue();
    if (
      asset.amount !==
      (asset.rawAmount !== null && asset.decimals !== null
        ? formatBscHoldingAmount(asset.rawAmount, asset.decimals)
        : null)
    )
      issue();
    if (
      asset.rawAmount === null
        ? asset.raw.balanceHex !== null
        : !asset.raw.balanceHex ||
          !(asset.kind === "native" ? quantitySchema : wordSchema).safeParse(
            asset.raw.balanceHex,
          ).success ||
          BigInt(asset.raw.balanceHex) !== BigInt(asset.rawAmount)
    )
      issue();
    if (asset.kind === "native") {
      if (
        asset.contract !== null ||
        asset.symbol !== "BNB" ||
        asset.name !== "BNB" ||
        asset.decimals !== 18 ||
        asset.metadataStatus !== "network-native" ||
        asset.labelSource !== "network" ||
        asset.raw.decimalsHex !== null
      )
        issue();
    } else if (
      asset.contract === null ||
      asset.labelSource !== "unavailable" ||
      asset.symbol !== null ||
      asset.name !== null ||
      asset.metadataStatus === "network-native" ||
      (asset.decimals === null
        ? asset.raw.decimalsHex !== null
        : asset.raw.decimalsHex === null ||
          BigInt(asset.raw.decimalsHex) !== BigInt(asset.decimals))
    )
      issue();
  });
export type BscHoldingAsset = z.infer<typeof bscHoldingAssetSchema>;

export const bscHoldingsResultSchema = z
  .object({
    version: z.literal("2026-09-09.1"),
    ownerId: z.string().guid(),
    scope: bscHoldingsRequestSchema,
    fetchedAt: z.string().datetime(),
    status: z.enum(["snapshot", "partial"]),
    ownership: z.literal("not-verified"),
    valuation: z.null(),
    taxImport: z.literal(false),
    source: z
      .object({
        rpcUrl: z.literal(BSC_HOLDINGS_NETWORK.rpcUrl),
        balanceBasis: z.literal("rpc-block-hash"),
        metadataBasis: z.literal("rpc-decimals-only"),
        independentVerification: z.literal(false),
        contractStandardVerification: z.literal("not-performed"),
        historicalArchive: z.literal(false),
      })
      .strict(),
    snapshot: z
      .object({
        number: uintSchema,
        hash: hashSchema,
        timestamp: z.string().datetime(),
        ageMs: z.number().int().nonnegative().max(3_600_000),
        basis: z.literal("rpc-finalized"),
        hashRechecked: z.literal(true),
      })
      .strict(),
    coverage: z
      .object({
        basis: z.literal("native-and-user-listed-contracts"),
        discovery: z.literal("not-performed"),
        walletCompleteness: z.literal("unverified"),
        requestedTokenCount: z.number().int().min(0).max(18),
        balanceConfirmedCount: z.number().int().min(0).max(19),
        decimalsConfirmedCount: z.number().int().min(0).max(18),
      })
      .strict(),
    assets: z.array(bscHoldingAssetSchema).min(1).max(19),
    stats: z
      .object({
        httpRequests: z.number().int().min(2).max(21),
        logicalRpcRequests: z.number().int().min(3).max(40),
        responseBytes: z.number().int().min(0).max(2_000_000),
        durationMs: z.number().int().min(0).max(30_000),
      })
      .strict(),
  })
  .strict()
  .superRefine((result, ctx) => {
    const issue = () =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Inconsistent wallet scope or coverage",
      });
    if (result.assets.length === 0) {
      issue();
      return;
    }
    const network = BSC_HOLDINGS_NETWORK;
    if (
      result.ownerId !== result.scope.ownerId ||
      result.source.rpcUrl !== network.rpcUrl
    )
      issue();
    if (
      result.assets[0].kind !== "native" ||
      result.assets.filter((asset) => asset.kind === "native").length !== 1 ||
      result.assets.length !== result.scope.tokenContracts.length + 1 ||
      new Set(result.assets.map((asset) => asset.assetId)).size !==
        result.assets.length
    )
      issue();
    for (const [index, asset] of result.assets.entries()) {
      const id = `${network.chainId}:${asset.kind}${asset.kind === "token-contract" ? `:${asset.contract}` : ""}`;
      if (
        asset.assetId !== id ||
        (index > 0 && asset.contract !== result.scope.tokenContracts[index - 1])
      )
        issue();
    }
    const coverage = result.coverage;
    if (
      coverage.requestedTokenCount !== result.scope.tokenContracts.length ||
      coverage.balanceConfirmedCount !==
        result.assets.filter((asset) => asset.balanceStatus === "rpc-confirmed")
          .length ||
      coverage.decimalsConfirmedCount !==
        result.assets
          .slice(1)
          .filter((asset) => asset.metadataStatus === "rpc-decimals").length
    )
      issue();
    const partial = result.assets.some(
      (asset) =>
        asset.balanceStatus !== "rpc-confirmed" ||
        asset.metadataStatus === "unavailable",
    );
    if ((result.status === "partial") !== partial) issue();
    if (
      result.stats.logicalRpcRequests >
        4 + 2 * result.scope.tokenContracts.length ||
      result.stats.httpRequests > result.stats.logicalRpcRequests
    )
      issue();
    const ageMs = Math.max(
      0,
      Date.parse(result.fetchedAt) - Date.parse(result.snapshot.timestamp),
    );
    if (
      ageMs !== result.snapshot.ageMs ||
      Date.parse(result.snapshot.timestamp) >
        Date.parse(result.fetchedAt) + 30_000
    )
      issue();
  });
export type BscHoldingsResult = z.infer<typeof bscHoldingsResultSchema>;
export type BscHoldingsActionResult =
  | { ok: true; result: BscHoldingsResult }
  | { ok: false; error: string };

export function bscHoldingsJson(result: BscHoldingsResult): string {
  return JSON.stringify(bscHoldingsResultSchema.parse(result), null, 2);
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  // Force decimal and hex text to stay text in spreadsheet applications.
  if (
    /^[\s]*[=+@-]/.test(text) ||
    /^(?:0x[0-9a-f]+|\d+(?:\.\d+)?)$/i.test(text)
  )
    text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function bscHoldingsCsv(rawResult: BscHoldingsResult): string {
  const result = bscHoldingsResultSchema.parse(rawResult);
  const rows: unknown[][] = [
    [
      "scope",
      "native BNB and up to 18 explicit user-listed token contracts; no token discovery",
    ],
    ["owner_id", result.ownerId],
    ["wallet_brand", result.scope.brand],
    ["network", result.scope.network],
    ["address", result.scope.address],
    ["ownership", result.ownership],
    ["status", result.status],
    ["fetched_at", result.fetchedAt],
    ["snapshot_block", result.snapshot.number],
    ["snapshot_hash", result.snapshot.hash],
    ["snapshot_timestamp", result.snapshot.timestamp],
    ["snapshot_basis", result.snapshot.basis],
    ["snapshot_age_ms", result.snapshot.ageMs],
    ["requested_token_contracts", JSON.stringify(result.scope.tokenContracts)],
    ["coverage", result.coverage.basis],
    ["token_discovery", result.coverage.discovery],
    ["wallet_completeness", result.coverage.walletCompleteness],
    ["rpc_provider", result.source.rpcUrl],
    ["valuation", "not-provided"],
    ["tax_import", "false"],
    ["notice", BSC_HOLDINGS_NOTICE],
    [],
    [
      "asset_id",
      "kind",
      "contract",
      "symbol",
      "name",
      "raw_amount",
      "decimals",
      "amount",
      "balance_status",
      "metadata_status",
      "label_source",
      "balance_issue",
      "metadata_issue",
      "raw_fields_json",
    ],
    ...result.assets.map((asset) => [
      asset.assetId,
      asset.kind,
      asset.contract,
      asset.symbol,
      asset.name,
      asset.rawAmount,
      asset.decimals,
      asset.amount,
      asset.balanceStatus,
      asset.metadataStatus,
      asset.labelSource,
      asset.balanceIssue,
      asset.metadataIssue,
      JSON.stringify(asset.raw),
    ]),
  ];
  return "\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
}
