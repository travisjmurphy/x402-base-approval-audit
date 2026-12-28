// Live read-only verification of every bundled token/spender/Multicall3 address on Base mainnet.
// Tokens: eth_getCode + eth_call symbol()/decimals(). Spenders + Multicall3: eth_getCode. Multicall3 aggregate3 smoke call.
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOKENS, SPENDERS, MULTICALL3 } from '../built/registry.js';
import { DEFAULT_BASE_RPCS } from '../built/config.js';
import { decodeString } from '../built/rpc.js';
import { encodeAggregate3, decodeAggregate3 } from '../built/multicall.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let usedRpc = null;
async function one(method, params) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const url = DEFAULT_BASE_RPCS[attempt % DEFAULT_BASE_RPCS.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json();
      if (j.error || j.result === undefined) { await sleep(600 * (attempt + 1)); continue; }
      usedRpc = usedRpc || url;
      return j.result;
    } catch { await sleep(600 * (attempt + 1)); }
  }
  throw new Error('RPC failed for ' + method);
}
const chainId = parseInt(await one('eth_chainId', []), 16);
const tokens = [];
for (const t of TOKENS) {
  const code = await one('eth_getCode', [t.address, 'latest']);
  const sym = decodeString(await one('eth_call', [{ to: t.address, data: '0x95d89b41' }, 'latest']));
  const decHex = await one('eth_call', [{ to: t.address, data: '0x313ce567' }, 'latest']);
  const decimals = decHex && decHex !== '0x' ? Number(BigInt(decHex)) : null;
  const codeBytes = code && code !== '0x' ? (code.length - 2) / 2 : 0;
  tokens.push({ symbol: t.symbol, address: t.address, bundledDecimals: t.decimals, hasCode: codeBytes > 0, codeBytes, onchainSymbol: sym, onchainDecimals: decimals, verified: codeBytes > 0 && sym === t.symbol && decimals === t.decimals });
  await sleep(150);
}
const spenders = [];
for (const s of [...SPENDERS.map((s) => ({ name: s.name, address: s.address })), { name: 'Multicall3', address: MULTICALL3 }]) {
  const code = await one('eth_getCode', [s.address, 'latest']);
  const codeBytes = code && code !== '0x' ? (code.length - 2) / 2 : 0;
  spenders.push({ ...s, hasCode: codeBytes > 0, codeBytes, verified: codeBytes > 0 });
  await sleep(150);
}
const mcData = encodeAggregate3(TOKENS.map((t) => ({ target: t.address, allowFailure: true, callData: '0x95d89b41' })));
const mcRes = decodeAggregate3(await one('eth_call', [{ to: MULTICALL3, data: mcData }, 'latest']), TOKENS.length);
const multicall3Check = { aggregate3Symbols: mcRes ? mcRes.map((r, i) => ({ token: TOKENS[i].symbol, success: r.success, symbol: decodeString(r.returnData) })) : null };
multicall3Check.ok = !!mcRes && mcRes.every((r, i) => r.success && decodeString(r.returnData) === TOKENS[i].symbol);

const allVerified = chainId === 8453 && tokens.every((t) => t.verified) && spenders.every((s) => s.verified) && multicall3Check.ok;
const out = { ranAt: new Date().toISOString(), note: 'Read-only eth_getCode/eth_call against public Base RPC. Nothing signed or sent.', rpc: usedRpc, chainId, allVerified, tokens, spendersAndMulticall3: spenders, multicall3Check };
mkdirSync(resolve(ROOT, 'smoke-results'), { recursive: true });
writeFileSync(resolve(ROOT, 'smoke-results/registry-verification.json'), JSON.stringify(out, null, 2) + '\n');
console.log('chainId', chainId, 'tokens verified', tokens.filter((t) => t.verified).length + '/' + tokens.length, 'spenders+multicall3 verified', spenders.filter((s) => s.verified).length + '/' + spenders.length, 'multicall3 aggregate3 ok', multicall3Check.ok, 'ALL', allVerified);
if (!allVerified) process.exit(1);
