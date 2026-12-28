// Bundled Base mainnet token + spender registry for x402-base-approval-audit.
// Every address below was checked live on Base mainnet (chainId 8453) on 2026-12-28:
// tokens via eth_getCode + eth_call symbol()/decimals(); spenders + Multicall3 via eth_getCode.
// Raw output: smoke-results/registry-verification.json. Addresses stored lowercase.

export interface TokenEntry { address: string; symbol: string; decimals: number }
export interface SpenderEntry { address: string; name: string; kind: 'router' | 'permit2' | 'lending_pool' | 'aggregator' }

export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

export const TOKENS: TokenEntry[] = [
  { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', decimals: 6 },
  { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18 },
  { address: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf', symbol: 'cbBTC', decimals: 8 },
  { address: '0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22', symbol: 'cbETH', decimals: 18 },
  { address: '0x940181a94a35a4569e4529a3cdfb74e38fd98631', symbol: 'AERO', decimals: 18 },
  { address: '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca', symbol: 'USDbC', decimals: 6 },
  { address: '0x50c5725949a6f0c72e6c4a641f24049a917db0cb', symbol: 'DAI', decimals: 18 },
  { address: '0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42', symbol: 'EURC', decimals: 6 },
  { address: '0x4ed4e862860bed51a9570b96d89af5e1b0efefed', symbol: 'DEGEN', decimals: 18 },
  { address: '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b', symbol: 'VIRTUAL', decimals: 18 },
  { address: '0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452', symbol: 'wstETH', decimals: 18 },
];

export const SPENDERS: SpenderEntry[] = [
  { address: '0x000000000022d473030f116ddee9f6b43ac78ba3', name: 'Permit2 (canonical)', kind: 'permit2' },
  { address: '0x6ff5693b99212da76ad316178a184ab56d299b43', name: 'Uniswap Universal Router (Base)', kind: 'router' },
  { address: '0xfdf682f51fe81aa4898f0ae2163d8a55c127fbc7', name: 'Uniswap Universal Router 2.1.1 (Base)', kind: 'router' },
  { address: '0xd6145b2d3f379919e8cdeda7b97e37c4b2ca9c40', name: 'Uniswap Universal Router 2.1.2 (Base)', kind: 'router' },
  { address: '0x2626664c2603336e57b271c5c0b26f421741e481', name: 'Uniswap V3 SwapRouter02 (Base)', kind: 'router' },
  { address: '0xcf77a3ba9a5ca399b7c97c74d54e5b1beb874e43', name: 'Aerodrome Router (Base)', kind: 'router' },
  { address: '0xa238dd80c259a72e81d7e4664a9801593f98d1c5', name: 'Aave V3 Pool (Base)', kind: 'lending_pool' },
  { address: '0x111111125421ca6dc452d289314280a0f8842a65', name: '1inch Aggregation Router v6', kind: 'aggregator' },
  { address: '0xdef1c0ded9bec7f1a1670819833240f027b25eff', name: '0x Exchange Proxy', kind: 'aggregator' },
  { address: '0x0000000000001ff3684f28c67538d4d072c22734', name: '0x AllowanceHolder', kind: 'aggregator' },
  { address: '0x19ceead7105607cd444f5ad10dd51356436095a1', name: 'Odos Router v2', kind: 'aggregator' },
  { address: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', name: 'KyberSwap MetaAggregationRouterV2', kind: 'aggregator' },
];

const tokenByAddr = new Map(TOKENS.map((t) => [t.address, t]));
const tokenBySym = new Map(TOKENS.map((t) => [t.symbol.toLowerCase(), t]));
const spenderByAddr = new Map(SPENDERS.map((s) => [s.address, s]));

export const registryToken = (address: string) => tokenByAddr.get(address.toLowerCase()) ?? null;
export const registryTokenBySymbol = (sym: string) => tokenBySym.get(sym.trim().toLowerCase()) ?? null;
export const registrySpender = (address: string) => spenderByAddr.get(address.toLowerCase()) ?? null;
