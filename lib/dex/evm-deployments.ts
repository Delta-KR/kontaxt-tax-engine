/** DEX-specific providers: historical state is required; wallet holdings keep their own catalog. */
export const EVM_DEX_NETWORKS = {
  ethereum: {
    name: 'Ethereum', chainId: 1, rpcUrl: 'https://eth.drpc.org', indexerUrl: 'https://eth.blockscout.com',
    rpcSource: 'https://drpc.org/docs/ethereum-api', historicalStateSource: 'https://drpc.org/docs/howitworks/archive-nodes',
    providerValidation: 'public-historical-block-hash-probe-2026-09-10',
  },
  base: {
    name: 'Base', chainId: 8453, rpcUrl: 'https://mainnet.base.org', indexerUrl: 'https://base.blockscout.com',
    rpcSource: 'https://docs.base.org/get-started/connect-to-base', historicalStateSource: null,
    providerValidation: 'public-historical-block-hash-probe-2026-09-10',
  },
} as const;

/** Official v3 deployments, reviewed 2026-09-10. Every pool is checked at the transaction block. */
export const EVM_V3_DEPLOYMENTS = {
  ethereum: {
    'uniswap-v3': {
      chainId: 1, factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
      factories: ['0x1f98431c8ad98523631ae4a59f267346ea31f984'],
      source: 'https://developers.uniswap.org/docs/protocols/v3/deployments/v3-ethereum-deployments',
    },
    'pancakeswap-v3': {
      chainId: 1, factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
      factories: ['0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865'],
      source: 'https://developer.pancakeswap.finance/contracts/v3/addresses',
    },
    'aerodrome-slipstream': null,
  },
  base: {
    'uniswap-v3': {
      chainId: 8453, factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd',
      factories: ['0x33128a8fc17869897dce68ed026d694621f6fdfd'],
      source: 'https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments',
    },
    'pancakeswap-v3': {
      chainId: 8453, factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
      factories: ['0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865'],
      source: 'https://developer.pancakeswap.finance/contracts/v3/addresses',
    },
    'aerodrome-slipstream': {
      chainId: 8453, factory: null,
      // Initial, Gauge Caps, and Gauges V3 coexist. Never infer a factory from an event topic.
      factories: ['0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a', '0xade65c38cd4849adba595a4323a8c7ddfe89716a', '0xf8f2eb4940cfe7d13603dddd87f123820fc061ef'],
      source: 'https://github.com/aerodrome-finance/slipstream/blob/main/README.md',
    },
  },
} as const;

// Keccak-256 of the official Solidity signatures, not SHA3-256.
// https://github.com/Uniswap/v3-core/blob/main/contracts/interfaces/pool/IUniswapV3PoolEvents.sol
export const V3_SWAP_TOPIC = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
// Pancake adds uint128 protocolFeesToken0 and uint128 protocolFeesToken1 to Swap.
// https://github.com/pancakeswap/pancake-v3-contracts/blob/main/projects/v3-core/contracts/interfaces/pool/IPancakeV3PoolEvents.sol
export const PANCAKE_V3_SWAP_TOPIC = '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83';
export const EVM_V3_PROTOCOLS = {
  'uniswap-v3': { name: 'Uniswap v3', swapTopic: V3_SWAP_TOPIC, swapDataWords: 5 },
  'pancakeswap-v3': { name: 'PancakeSwap v3', swapTopic: PANCAKE_V3_SWAP_TOPIC, swapDataWords: 7 },
  // Same event signature as Uniswap; registration uses int24 tickSpacing, never dynamic fees.
  // https://github.com/aerodrome-finance/slipstream/blob/main/contracts/core/interfaces/pool/ICLPoolEvents.sol
  'aerodrome-slipstream': { name: 'Aerodrome Slipstream', swapTopic: V3_SWAP_TOPIC, swapDataWords: 5 },
} as const;
export type EvmV3Protocol = keyof typeof EVM_V3_PROTOCOLS;
export const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const V3_READ_SELECTORS = { token0: '0x0dfe1681', token1: '0xd21220a7', fee: '0xddca3f43', getPool: '0x1698ee82', decimals: '0x313ce567' } as const;
// ICLFactory.getPool(address,address,int24) is distinct from the uint24 Uniswap selector.
export const SLIPSTREAM_READ_SELECTORS = { tickSpacing: '0xd0c93a7c', factory: '0xc45a0155', getPool: '0x28af8d0b' } as const;
