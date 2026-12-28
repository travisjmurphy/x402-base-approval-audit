// Base Wallet Token Allowance & Revoke-Calldata Scanner engine.
// 100% direct Base JSON-RPC (eth_call via Multicall3 aggregate3, with chunked individual eth_call fallback,
// plus eth_getCode) + statically bundled OFAC SDN snapshot. Zero third-party HTTP APIs.
import { BASE_CHAIN_ID } from './config.js';
import { BaseRpcAllowRevert, UpstreamError, decodeString, decodeUint, pad32, type FetchLike, type RpcCall, type RpcOutcome } from './rpc.js';
import { MULTICALL3, SPENDERS, TOKENS, registrySpender, registryToken, registryTokenBySymbol, type SpenderEntry, type TokenEntry } from './registry.js';
import { codeCache as defaultCodeCache, tokenMetaCache as defaultMetaCache, codeInfo, type CodeCache, type TokenMetaCache } from './cache.js';
import { checkSanctions, snapshotOk, OFAC } from './sanctions.js';
import { decodeAggregate3, encodeAggregate3 } from './multicall.js';

export const EXAMPLE_OWNER = '0x000000000000000000000000000000000000dEaD';
export const UNLIMITED_THRESHOLD = 1n << 255n;
export const MAX_TOKENS = 25;
export const MAX_SPENDERS = 30;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export type RiskLevel = 'SAFE' | 'WARN' | 'HIGH_RISK';

export class AuditUnavailable extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = 'AuditUnavailable'; }
}
export class AuditInvalidInput extends Error {
  constructor(message: string) { super(message); this.name = 'AuditInvalidInput'; }
}

export interface AuditInput {
  owner: string;
  tokens: string[];
  spenders: string[];
  includeZeroAllowances: boolean;
  replaceDefaults: boolean;
}

export interface RevokeTx {
  chainId: 8453;
  from: string;
  to: string;
  data: string;
  value: '0x0';
  method: 'approve(address,uint256)';
  args: { spender: string; amount: '0' };
}

export function revokeCalldata(spender: string): string {
  return '0x095ea7b3' + pad32(spender) + '0'.repeat(64);
}

export function buildRevokeTx(token: string, spender: string, owner: string): RevokeTx {
  return {
    chainId: 8453,
    from: owner.toLowerCase(),
    to: token.toLowerCase(),
    data: revokeCalldata(spender),
    value: '0x0',
    method: 'approve(address,uint256)',
    args: { spender: spender.toLowerCase(), amount: '0' },
  };
}

export function formatUnits(raw: bigint, decimals: number): string {
  if (decimals <= 0) return raw.toString(10);
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = (raw % base).toString(10).padStart(decimals, '0').replace(/0+$/, '');
  return frac ? whole.toString(10) + '.' + frac : whole.toString(10);
}

export type SpenderClass = 'canonical' | 'unknown_contract' | 'eoa';

// Deterministic classification of one active allowance (allowance > 0).
export function classifyAllowance(p: { unlimited: boolean; spenderClass: SpenderClass; spenderSanctioned: boolean; atRisk: bigint }): { riskLevel: RiskLevel; reasonCodes: string[] } {
  const reasons: string[] = [];
  if (p.spenderSanctioned) reasons.push('OFAC_SANCTIONED_SPENDER');
  if (p.spenderClass === 'eoa') reasons.push('SPENDER_IS_EOA');
  if (p.unlimited && p.spenderClass === 'unknown_contract') reasons.push('UNLIMITED_APPROVAL_UNKNOWN_SPENDER');
  if (!p.unlimited && p.spenderClass === 'unknown_contract' && p.atRisk > 0n) reasons.push('UNKNOWN_SPENDER_WITH_EXPOSURE');
  if (reasons.length) return { riskLevel: 'HIGH_RISK', reasonCodes: reasons };
  if (p.unlimited && p.spenderClass === 'canonical') return { riskLevel: 'WARN', reasonCodes: ['UNLIMITED_APPROVAL_CANONICAL_SPENDER'] };
  if (!p.unlimited && p.spenderClass === 'unknown_contract') return { riskLevel: 'WARN', reasonCodes: ['BOUNDED_APPROVAL_UNKNOWN_SPENDER'] };
  return { riskLevel: 'SAFE', reasonCodes: [] };
}

function toList(v: unknown): unknown[] | null {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.startsWith('[')) { try { const j = JSON.parse(s); return Array.isArray(j) ? j : null; } catch { return null; } }
    return s.split(',').map((x) => x.trim()).filter(Boolean);
  }
  return null;
}

function toBool(v: unknown): boolean | null {
  if (v === undefined || v === null || v === '') return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') { const s = v.trim().toLowerCase(); if (['true', '1', 'yes'].includes(s)) return true; if (['false', '0', 'no'].includes(s)) return false; }
  return null;
}

const bad = (message: string, hint?: string) => ({ ok: false as const, status: 400 as const, body: { error: 'INVALID_INPUT', message, ...(hint ? { hint } : {}), charged: false, settled: false } });

export function validateInput(raw: Record<string, unknown>): { ok: true; input: AuditInput } | { ok: false; status: 400; body: Record<string, unknown> } {
  let owner = typeof raw.owner === 'string' ? raw.owner.trim() : raw.owner === undefined || raw.owner === null || raw.owner === '' ? '' : null;
  if (owner === null) return bad('owner must be a string Base address (0x + 40 hex).');
  if (!owner) owner = EXAMPLE_OWNER; // bare GET / empty body -> example owner so x402 probes receive the 402 challenge
  if (!ADDR_RE.test(owner)) return bad('owner must be a Base address: 0x followed by 40 hex characters.');

  const tokensRaw = toList(raw.tokens);
  if (tokensRaw === null) return bad('tokens must be an array of ERC-20 addresses or registry symbols.');
  const tokens: string[] = [];
  for (const t of tokensRaw) {
    if (typeof t !== 'string') return bad('tokens entries must be strings.');
    const s = t.trim();
    if (ADDR_RE.test(s)) { tokens.push(s.toLowerCase()); continue; }
    const bySym = registryTokenBySymbol(s);
    if (bySym) { tokens.push(bySym.address); continue; }
    return bad('Unknown token "' + s.slice(0, 60) + '".', 'Use a 0x address or one of: ' + TOKENS.map((x) => x.symbol).join(', '));
  }

  const spendersRaw = toList(raw.spenders);
  if (spendersRaw === null) return bad('spenders must be an array of addresses.');
  const spenders: string[] = [];
  for (const s of spendersRaw) {
    if (typeof s !== 'string' || !ADDR_RE.test(s.trim())) return bad('spenders entries must be Base addresses: 0x followed by 40 hex characters.');
    spenders.push(s.trim().toLowerCase());
  }

  const includeZeroAllowances = toBool(raw.includeZeroAllowances);
  if (includeZeroAllowances === null) return bad('includeZeroAllowances must be a boolean.');
  const replaceDefaults = toBool(raw.replaceDefaults);
  if (replaceDefaults === null) return bad('replaceDefaults must be a boolean.');
  if (replaceDefaults && !spenders.length) return bad('replaceDefaults=true requires at least one entry in spenders.');

  return { ok: true, input: { owner: owner.toLowerCase(), tokens: [...new Set(tokens)], spenders: [...new Set(spenders)], includeZeroAllowances, replaceDefaults } };
}

export interface AuditDeps {
  rpcUrls: string[];
  fetchImpl?: FetchLike;
  codeCache?: CodeCache;
  metaCache?: TokenMetaCache;
  now?: () => Date;
}

interface ResolvedToken { address: string; symbol: string | null; decimals: number | null; registry: boolean }
interface ResolvedSpender { address: string; name: string | null; registry: SpenderEntry | null }

const SEL = { allowance: '0xdd62ed3e', balanceOf: '0x70a08231', symbol: '0x95d89b41', decimals: '0x313ce567' };

function outcomeToHex(o: RpcOutcome | undefined): string | null {
  if (!o || !o.ok || typeof o.result !== 'string') return null;
  return o.result;
}

export async function runApprovalAudit(input: AuditInput, deps: AuditDeps) {
  const started = Date.now();
  const rpc = new BaseRpcAllowRevert(deps.rpcUrls, deps.fetchImpl ?? fetch, 6000, 20);
  const codeCache = deps.codeCache ?? defaultCodeCache;
  const metaCache = deps.metaCache ?? defaultMetaCache;
  let rpcRequests = 0;

  // ---- resolve scan set ----
  const tokens: ResolvedToken[] = TOKENS.map((t: TokenEntry) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals, registry: true }));
  for (const a of input.tokens) {
    if (tokens.some((t) => t.address === a)) continue;
    const cached = metaCache.get(BASE_CHAIN_ID, a);
    tokens.push({ address: a, symbol: cached?.symbol ?? null, decimals: cached ? cached.decimals : null, registry: false });
  }
  const spenders: ResolvedSpender[] = input.replaceDefaults ? [] : SPENDERS.map((s) => ({ address: s.address, name: s.name, registry: s }));
  for (const a of input.spenders) {
    if (spenders.some((s) => s.address === a)) continue;
    const reg = registrySpender(a);
    spenders.push({ address: a, name: reg?.name ?? null, registry: reg });
  }
  if (tokens.length > MAX_TOKENS) throw new AuditInvalidInput('Too many tokens (' + tokens.length + '). Max ' + MAX_TOKENS + ' including the ' + TOKENS.length + ' registry tokens.');
  if (spenders.length > MAX_SPENDERS) throw new AuditInvalidInput('Too many spenders (' + spenders.length + '). Max ' + MAX_SPENDERS + ' including defaults.');

  const owner = input.owner;

  // ---- build read plan ----
  type Plan = { kind: 'allowance'; ti: number; si: number } | { kind: 'balance'; ti: number } | { kind: 'symbol'; ti: number } | { kind: 'decimals'; ti: number };
  const plan: Plan[] = [];
  const calls: { target: string; data: string }[] = [];
  tokens.forEach((t, ti) => {
    plan.push({ kind: 'balance', ti }); calls.push({ target: t.address, data: SEL.balanceOf + pad32(owner) });
    if (!t.registry && t.decimals === null) {
      plan.push({ kind: 'symbol', ti }); calls.push({ target: t.address, data: SEL.symbol });
      plan.push({ kind: 'decimals', ti }); calls.push({ target: t.address, data: SEL.decimals });
    }
    spenders.forEach((s, si) => {
      plan.push({ kind: 'allowance', ti, si }); calls.push({ target: t.address, data: SEL.allowance + pad32(owner) + pad32(s.address) });
    });
  });

  // spenders needing eth_getCode: non-registry, and not cached as contracts
  const codeTargets = spenders.filter((s) => !s.registry);
  const codeKnown = new Map<string, boolean>();
  const codeToFetch: string[] = [];
  for (const s of codeTargets) {
    const c = codeCache.get(BASE_CHAIN_ID, s.address);
    if (c && c.isContract) codeKnown.set(s.address, true); else codeToFetch.push(s.address);
  }

  // ---- execute: one JSON-RPC batch = Multicall3 aggregate3 + eth_getCode(s) ----
  let results: (string | null)[] | null = null;
  let multicallUsed = false;
  const codeResults = new Map<string, string>();
  try {
    const mcData = encodeAggregate3(calls.map((c) => ({ target: c.target, allowFailure: true, callData: c.data })));
    const batch: RpcCall[] = [
      { method: 'eth_call', params: [{ to: MULTICALL3, data: mcData }, 'latest'] },
      ...codeToFetch.map((a) => ({ method: 'eth_getCode', params: [a, 'latest'] })),
    ];
    rpcRequests++;
    const out = await rpc.callMany(batch);
    const mc = outcomeToHex(out[0]);
    const decoded = mc ? decodeAggregate3(mc, calls.length) : null;
    if (decoded) {
      results = decoded.map((d) => (d.success ? d.returnData : null));
      multicallUsed = true;
      codeToFetch.forEach((a, i) => { const r = out[i + 1]; if (r && r.ok && typeof r.result === 'string') codeResults.set(a, r.result); });
      if (codeResults.size !== codeToFetch.length) throw new UpstreamError('eth_getCode incomplete');
    }
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    results = null;
  }

  if (!results) {
    // Fallback: chunked individual eth_calls (+ eth_getCode), tolerating per-call reverts.
    const indiv: RpcCall[] = [
      ...calls.map((c) => ({ method: 'eth_call', params: [{ to: c.target, data: c.data }, 'latest'] })),
      ...codeToFetch.map((a) => ({ method: 'eth_getCode', params: [a, 'latest'] })),
    ];
    rpcRequests += Math.ceil(indiv.length / 20);
    let out: RpcOutcome[];
    try { out = await rpc.callMany(indiv); } catch { throw new AuditUnavailable('UPSTREAM_RPC_UNAVAILABLE', 'All Base RPCs failed.'); }
    results = calls.map((_, i) => outcomeToHex(out[i]));
    codeToFetch.forEach((a, i) => { const r = out[calls.length + i]; if (r && r.ok && typeof r.result === 'string') codeResults.set(a, r.result); });
    if (codeResults.size !== codeToFetch.length) throw new AuditUnavailable('UPSTREAM_RPC_UNAVAILABLE', 'eth_getCode did not complete.');
    multicallUsed = false;
  }

  for (const a of codeToFetch) {
    const info = await codeInfo(codeResults.get(a));
    codeKnown.set(a, info.isContract);
    await Promise.resolve(codeCache.put(BASE_CHAIN_ID, a, info));
  }

  // ---- interpret reads ----
  const balances = new Map<number, bigint>();
  const allowances = new Map<string, bigint>();
  const unreadableTokens = new Set<number>();
  plan.forEach((p, i) => {
    const hex = results![i];
    if (p.kind === 'balance') {
      const v = decodeUint(hex);
      if (v === null) unreadableTokens.add(p.ti); else balances.set(p.ti, BigInt(v));
    } else if (p.kind === 'allowance') {
      const v = decodeUint(hex);
      if (v === null) unreadableTokens.add(p.ti); else allowances.set(p.ti + ':' + p.si, BigInt(v));
    } else if (p.kind === 'symbol') {
      tokens[p.ti]!.symbol = decodeString(hex);
    } else if (p.kind === 'decimals') {
      const v = decodeUint(hex);
      if (v !== null && Number(v) <= 77) tokens[p.ti]!.decimals = Number(v);
    }
  });
  for (let ti = 0; ti < tokens.length; ti++) {
    const t = tokens[ti]!;
    if (t.registry && unreadableTokens.has(ti)) throw new AuditUnavailable('TOKEN_READ_FAILED', 'Registry token ' + t.symbol + ' did not return allowance/balance data.');
    if (!t.registry) {
      if (unreadableTokens.has(ti) || t.decimals === null) {
        throw new AuditInvalidInput('Token ' + t.address + ' did not respond as an ERC-20 (allowance/balanceOf/decimals unreadable).');
      }
      metaCache.put(BASE_CHAIN_ID, t.address, { symbol: t.symbol, decimals: t.decimals });
    }
  }

  if (!snapshotOk(OFAC)) throw new AuditUnavailable('SANCTIONS_SNAPSHOT_UNAVAILABLE', 'Bundled OFAC snapshot failed self-check.');
  const sanc = checkSanctions([{ role: 'owner', address: owner }, ...spenders.map((s) => ({ role: 'spender', address: s.address }))]);
  const ownerSanctioned = sanc.hits.some((h) => h.role === 'owner');
  const sanctionedSpenders = new Set(sanc.hits.filter((h) => h.role === 'spender').map((h) => h.address));

  const spenderClassOf = (s: ResolvedSpender): SpenderClass => (s.registry ? 'canonical' : codeKnown.get(s.address) ? 'unknown_contract' : 'eoa');

  const rows: any[] = [];
  let activeCount = 0, highRiskCount = 0, warnCount = 0, safeCount = 0;
  for (let ti = 0; ti < tokens.length; ti++) {
    const t = tokens[ti]!;
    const bal = balances.get(ti) ?? 0n;
    for (let si = 0; si < spenders.length; si++) {
      const s = spenders[si]!;
      const allowance = allowances.get(ti + ':' + si) ?? 0n;
      if (allowance === 0n && !input.includeZeroAllowances) continue;
      const cls = spenderClassOf(s);
      const spenderSanctioned = sanctionedSpenders.has(s.address);
      const unlimited = allowance >= UNLIMITED_THRESHOLD;
      const atRisk = bal < allowance ? bal : allowance;
      let riskLevel: RiskLevel = 'SAFE';
      let reasonCodes: string[] = [];
      if (allowance > 0n) {
        activeCount++;
        ({ riskLevel, reasonCodes } = classifyAllowance({ unlimited, spenderClass: cls, spenderSanctioned, atRisk }));
      } else {
        reasonCodes = ['NO_ALLOWANCE'];
      }
      if (allowance > 0n) { if (riskLevel === 'HIGH_RISK') highRiskCount++; else if (riskLevel === 'WARN') warnCount++; else safeCount++; }
      const flagged = allowance > 0n && riskLevel !== 'SAFE';
      const dec = t.decimals ?? 0;
      rows.push({
        token: t.address,
        tokenSymbol: t.symbol,
        tokenDecimals: t.decimals,
        spender: s.address,
        spenderName: s.name,
        spenderType: cls,
        spenderSanctioned,
        allowance: allowance.toString(10),
        allowanceFormatted: formatUnits(allowance, dec),
        unlimited,
        ownerBalance: bal.toString(10),
        ownerBalanceFormatted: formatUnits(bal, dec),
        atRiskAmount: atRisk.toString(10),
        atRiskAmountFormatted: formatUnits(atRisk, dec),
        riskLevel,
        reasonCodes,
        revokeTx: flagged ? buildRevokeTx(t.address, s.address, owner) : null,
      });
    }
  }

  const flaggedCount = highRiskCount + warnCount;
  let verdict: RiskLevel = highRiskCount > 0 ? 'HIGH_RISK' : warnCount > 0 ? 'WARN' : 'SAFE';
  const topReasons: string[] = [];
  if (ownerSanctioned) { verdict = 'HIGH_RISK'; topReasons.push('OWNER_OFAC_SANCTIONED'); }
  for (const r of rows) for (const c of r.reasonCodes) if (c !== 'NO_ALLOWANCE' && !topReasons.includes(c) && r.riskLevel !== 'SAFE') topReasons.push(c);

  const revokeBatch = rows.filter((r) => r.revokeTx).map((r) => ({ token: r.token, tokenSymbol: r.tokenSymbol, spender: r.spender, riskLevel: r.riskLevel, ...r.revokeTx }));

  return {
    verdict,
    owner,
    ownerSanctioned,
    chain: 'base',
    chainId: 8453,
    reasonCodes: topReasons,
    scannedTokens: tokens.map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals, registry: t.registry })),
    scannedSpenders: spenders.map((s) => ({ address: s.address, name: s.name, type: spenderClassOf(s), sanctioned: sanctionedSpenders.has(s.address) })),
    totalPairsChecked: tokens.length * spenders.length,
    activeAllowancesCount: activeCount,
    flaggedCount,
    highRiskCount,
    warnCount,
    safeCount,
    allowances: rows,
    revokeBatch,
    sanctions: { completed: sanc.completed, list: sanc.list, listDate: sanc.listDate, addressesInSnapshot: sanc.uniqueEvmAddressCount, hits: sanc.hits },
    checkedAt: (deps.now ? deps.now() : new Date()).toISOString(),
    meta: {
      multicallUsed,
      rpcUsed: rpc.usedUrl ? new URL(rpc.usedUrl).host : null,
      rpcRequests,
      cache: { code: codeCache.stats(), tokenMeta: metaCache.stats() },
      elapsedMs: Date.now() - started,
      dataSources: 'Direct Base JSON-RPC (Multicall3 aggregate3 / eth_call / eth_getCode) + bundled OFAC SDN snapshot',
      note: 'Read-only scan. revokeTx entries are unsigned approve(spender, 0) transactions for the owner to review and sign. Permit2 internal allowances are not ERC-20 allowances and are not listed.',
    },
  };
}

export { registryToken };
