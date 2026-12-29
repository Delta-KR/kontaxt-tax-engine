import { z } from 'zod';

/** A selected label, not a wallet SDK connection or proof of address ownership. */
export const WALLET_BRANDS = [
  { id: 'metamask', name: 'MetaMask' },
  { id: 'bitget-wallet', name: 'Bitget Wallet' },
  { id: 'binance-wallet', name: 'Binance Wallet' },
  { id: 'exodus', name: 'Exodus' },
  { id: 'trust-wallet', name: 'Trust Wallet' },
  { id: 'rabby', name: 'Rabby Wallet' },
  { id: 'coinbase-wallet', name: 'Coinbase Wallet' },
  { id: 'ledger', name: 'Ledger' },
  { id: 'trezor', name: 'Trezor' },
  { id: 'other', name: '다른 지갑' },
] as const;

export const walletBrandSchema = z.enum([
  'metamask', 'bitget-wallet', 'binance-wallet', 'exodus', 'trust-wallet',
  'rabby', 'coinbase-wallet', 'ledger', 'trezor', 'other',
]);
export type WalletBrand = z.infer<typeof walletBrandSchema>;
