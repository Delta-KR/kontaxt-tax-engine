/** Named mainnet subsets only. A program call does not establish a swap, asset
 * ownership, economic effect, or tax treatment. Sources checked 2026-09-09. */
export const SOLANA_PROGRAMS_VERSION = "2026-09-09.1" as const;
export const SOLANA_DEX_PROGRAMS = [
  {
    protocolId: "raydium",
    name: "Raydium",
    subset: "AMM v4",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
    source: "https://docs.raydium.io/reference/program-addresses",
  },
  {
    protocolId: "raydium",
    name: "Raydium",
    subset: "CPMM",
    programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
    source: "https://docs.raydium.io/reference/program-addresses",
  },
  {
    protocolId: "raydium",
    name: "Raydium",
    subset: "CLMM",
    programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
    source: "https://docs.raydium.io/reference/program-addresses",
  },
  {
    protocolId: "meteora",
    name: "Meteora",
    subset: "DLMM",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    source:
      "https://github.com/MeteoraAg/docs/blob/main/developer-guides/dlmm/typescript-sdk/reference.mdx",
  },
  {
    protocolId: "orca",
    name: "Orca",
    subset: "Whirlpools",
    programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
    source: "https://github.com/orca-so/whirlpools",
  },
  {
    protocolId: "pumpswap",
    name: "PumpSwap",
    subset: "Pump AMM",
    programId: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
    source:
      "https://github.com/pump-fun/pump-public-docs/blob/main/docs/PUMP_SWAP_README.md",
  },
] as const;
export type SolanaProtocolId =
  (typeof SOLANA_DEX_PROGRAMS)[number]["protocolId"];

// https://solana.com/docs/payments/how-payments-work
export const SOLANA_TOKEN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
] as const;
