import test from 'node:test';
import assert from 'node:assert/strict';
import { runApprovalAudit, validateInput, classifyAllowance, buildRevokeTx, revokeCalldata, formatUnits, AuditUnavailable, AuditInvalidInput, EXAMPLE_OWNER, UNLIMITED_THRESHOLD } from '../built/audit.js';
import { CodeCache, TokenMetaCache } from '../built/cache.js';
import { TOKENS, SPENDERS } from '../built/registry.js';
import { AERO_ROUTER, CUSTOM_TOKEN, MAX, OFAC_ADDR, OWNER, PERMIT2, UNKNOWN_CONTRACT, UNKNOWN_EOA, USDC, WETH, makeMockRpcFetch } from './helpers.mjs';

const RPCS = ['https://rpc.test'];
const fresh = () => ({ codeCache: new CodeCache(), metaCache: new TokenMetaCache() });
const input = (extra = {}) => { const v = validateInput({ owner: OWNER, ...extra }); assert.equal(v.ok, true, JSON.stringify(v.body ?? {})); return v.input; };
const row = (res, token, spender) => res.allowances.find((a) => a.token === token && a.spender === spender);
const run = (extra, opts = {}, deps = {}) => runApprovalAudit(input(extra), { rpcUrls: RPCS, fetchImpl: makeMockRpcFetch(opts), ...fresh(), ...deps });

test('input: bare/empty owner uses example owner; invalid owner rejected', () => {
  assert.equal(validateInput({}).input.owner, EXAMPLE_OWNER.toLowerCase());
  assert.equal(validateInput({ owner: '' }).input.owner, EXAMPLE_OWNER.toLowerCase());
  assert.equal(validateInput({ owner: '0x123' }).ok, false);
  assert.equal(validateInput({ owner: OWNER, tokens: ['NOTATOKEN'] }).ok, false);
  assert.equal(validateInput({ owner: OWNER, spenders: ['bad'] }).ok, false);
  assert.equal(validateInput({ owner: OWNER, includeZeroAllowances: 'maybe' }).ok, false);
  assert.equal(validateInput({ owner: OWNER, replaceDefaults: true }).ok, false);
});

test('input: symbol aliases, comma-separated GET lists, dedupe', () => {
  const v = validateInput({ owner: OWNER, tokens: 'usdc,WETH,' + CUSTOM_TOKEN, spenders: UNKNOWN_EOA + ',' + UNKNOWN_EOA, includeZeroAllowances: 'true' });
  assert.equal(v.ok, true);
  assert.deepEqual(v.input.tokens, [USDC, WETH, CUSTOM_TOKEN]);
  assert.deepEqual(v.input.spenders, [UNKNOWN_EOA]);
  assert.equal(v.input.includeZeroAllowances, true);
});

test('classification table: SAFE / WARN / HIGH_RISK rules', () => {
  const c = (p) => classifyAllowance({ unlimited: false, spenderClass: 'canonical', spenderSanctioned: false, atRisk: 1n, ...p });
  assert.equal(c({}).riskLevel, 'SAFE');
  assert.deepEqual(c({ unlimited: true }).reasonCodes, ['UNLIMITED_APPROVAL_CANONICAL_SPENDER']);
  assert.equal(c({ unlimited: true }).riskLevel, 'WARN');
  assert.equal(c({ spenderClass: 'unknown_contract', atRisk: 0n }).riskLevel, 'WARN');
  assert.equal(c({ spenderClass: 'unknown_contract', atRisk: 5n }).riskLevel, 'HIGH_RISK');
  assert.equal(c({ spenderClass: 'unknown_contract', unlimited: true, atRisk: 0n }).riskLevel, 'HIGH_RISK');
  assert.deepEqual(c({ spenderClass: 'eoa' }).reasonCodes, ['SPENDER_IS_EOA']);
  assert.equal(c({ spenderClass: 'eoa' }).riskLevel, 'HIGH_RISK');
  assert.deepEqual(c({ spenderSanctioned: true }).reasonCodes, ['OFAC_SANCTIONED_SPENDER']);
  assert.equal(c({ spenderSanctioned: true }).riskLevel, 'HIGH_RISK');
});

test('unlimited threshold is >= 2^255', async () => {
  assert.equal(UNLIMITED_THRESHOLD, 1n << 255n);
  const res = await run({}, { allowances: { [USDC + ':' + AERO_ROUTER]: (1n << 255n) - 1n, [WETH + ':' + AERO_ROUTER]: 1n << 255n } });
  assert.equal(row(res, USDC, AERO_ROUTER).unlimited, false);
  assert.equal(row(res, USDC, AERO_ROUTER).riskLevel, 'SAFE');
  assert.equal(row(res, WETH, AERO_ROUTER).unlimited, true);
  assert.equal(row(res, WETH, AERO_ROUTER).riskLevel, 'WARN');
});

test('no active allowances -> SAFE, compact output', async () => {
  const res = await run({});
  assert.equal(res.verdict, 'SAFE');
  assert.equal(res.activeAllowancesCount, 0);
  assert.deepEqual(res.allowances, []);
  assert.deepEqual(res.revokeBatch, []);
  assert.equal(res.totalPairsChecked, TOKENS.length * SPENDERS.length);
  assert.equal(res.chainId, 8453);
});

test('includeZeroAllowances=true lists every pair', async () => {
  const res = await run({ includeZeroAllowances: true });
  assert.equal(res.allowances.length, TOKENS.length * SPENDERS.length);
  assert.ok(res.allowances.every((a) => a.allowance === '0' && a.revokeTx === null));
});

test('bounded allowance to canonical spender -> SAFE, no revoke', async () => {
  const res = await run({}, { allowances: { [USDC + ':' + PERMIT2]: 1_000_000n }, balances: { [USDC]: 5_000_000n } });
  const r = row(res, USDC, PERMIT2);
  assert.equal(r.riskLevel, 'SAFE');
  assert.equal(r.revokeTx, null);
  assert.equal(r.atRiskAmount, '1000000');
  assert.equal(r.atRiskAmountFormatted, '1');
  assert.equal(res.verdict, 'SAFE');
});

test('unlimited allowance to canonical spender -> WARN + exact revoke calldata', async () => {
  const res = await run({}, { allowances: { [USDC + ':' + AERO_ROUTER]: MAX }, balances: { [USDC]: 2_500_000n } });
  const r = row(res, USDC, AERO_ROUTER);
  assert.equal(r.riskLevel, 'WARN');
  assert.deepEqual(r.reasonCodes, ['UNLIMITED_APPROVAL_CANONICAL_SPENDER']);
  assert.equal(r.atRiskAmount, '2500000');
  assert.equal(r.atRiskAmountFormatted, '2.5');
  assert.equal(res.verdict, 'WARN');
  assert.equal(res.flaggedCount, 1);
  const expected = '0x095ea7b3' + AERO_ROUTER.slice(2).padStart(64, '0') + '0'.repeat(64);
  assert.deepEqual(r.revokeTx, { chainId: 8453, from: OWNER, to: USDC, data: expected, value: '0x0', method: 'approve(address,uint256)', args: { spender: AERO_ROUTER, amount: '0' } });
  assert.equal(res.revokeBatch.length, 1);
  assert.equal(res.revokeBatch[0].data, expected);
});

test('revoke calldata encoding is exact approve(spender, 0)', () => {
  assert.equal(revokeCalldata('0x000000000022D473030F116dDEE9F6B43aC78BA3'), '0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3' + '0'.repeat(64));
  assert.equal(buildRevokeTx(USDC.toUpperCase().replace('0X', '0x'), PERMIT2, OWNER).to, USDC);
  assert.equal(revokeCalldata(PERMIT2).length, 10 + 64 + 64);
});

test('EOA spender (custom) -> HIGH_RISK SPENDER_IS_EOA', async () => {
  const res = await run({ spenders: [UNKNOWN_EOA] }, { allowances: { [WETH + ':' + UNKNOWN_EOA]: 10n ** 18n }, balances: { [WETH]: 10n ** 18n } });
  const r = row(res, WETH, UNKNOWN_EOA);
  assert.equal(r.spenderType, 'eoa');
  assert.equal(r.riskLevel, 'HIGH_RISK');
  assert.ok(r.reasonCodes.includes('SPENDER_IS_EOA'));
  assert.equal(res.verdict, 'HIGH_RISK');
  assert.equal(res.scannedSpenders.length, SPENDERS.length + 1);
});

test('OFAC sanctioned spender -> HIGH_RISK; OFAC owner -> ownerSanctioned + HIGH_RISK', async () => {
  const res = await run({ spenders: [OFAC_ADDR] }, { allowances: { [USDC + ':' + OFAC_ADDR]: 5n } });
  assert.ok(row(res, USDC, OFAC_ADDR).reasonCodes.includes('OFAC_SANCTIONED_SPENDER'));
  assert.equal(res.verdict, 'HIGH_RISK');
  const v = validateInput({ owner: OFAC_ADDR });
  const own = await runApprovalAudit(v.input, { rpcUrls: RPCS, fetchImpl: makeMockRpcFetch(), ...fresh() });
  assert.equal(own.ownerSanctioned, true);
  assert.equal(own.verdict, 'HIGH_RISK');
  assert.ok(own.reasonCodes.includes('OWNER_OFAC_SANCTIONED'));
  assert.equal(own.sanctions.addressesInSnapshot, 127);
});

test('unknown contract spender: unlimited -> HIGH_RISK; bounded with exposure -> HIGH_RISK; bounded zero balance -> WARN', async () => {
  const a = await run({ spenders: [UNKNOWN_CONTRACT] }, { allowances: { [USDC + ':' + UNKNOWN_CONTRACT]: MAX } });
  assert.equal(row(a, USDC, UNKNOWN_CONTRACT).spenderType, 'unknown_contract');
  assert.deepEqual(row(a, USDC, UNKNOWN_CONTRACT).reasonCodes, ['UNLIMITED_APPROVAL_UNKNOWN_SPENDER']);
  const b = await run({ spenders: [UNKNOWN_CONTRACT] }, { allowances: { [USDC + ':' + UNKNOWN_CONTRACT]: 100n }, balances: { [USDC]: 50n } });
  assert.equal(row(b, USDC, UNKNOWN_CONTRACT).riskLevel, 'HIGH_RISK');
  assert.equal(row(b, USDC, UNKNOWN_CONTRACT).atRiskAmount, '50');
  const c = await run({ spenders: [UNKNOWN_CONTRACT] }, { allowances: { [USDC + ':' + UNKNOWN_CONTRACT]: 100n }, balances: { [USDC]: 0n } });
  assert.equal(row(c, USDC, UNKNOWN_CONTRACT).riskLevel, 'WARN');
  assert.deepEqual(row(c, USDC, UNKNOWN_CONTRACT).reasonCodes, ['BOUNDED_APPROVAL_UNKNOWN_SPENDER']);
});

test('replaceDefaults scans only supplied spenders; custom token metadata read and formatted', async () => {
  const res = await run({ tokens: [CUSTOM_TOKEN], spenders: [UNKNOWN_CONTRACT], replaceDefaults: true }, { allowances: { [CUSTOM_TOKEN + ':' + UNKNOWN_CONTRACT]: 123_456_789n }, balances: { [CUSTOM_TOKEN]: 10n ** 9n } });
  assert.equal(res.scannedSpenders.length, 1);
  assert.equal(res.scannedTokens.length, TOKENS.length + 1);
  const r = row(res, CUSTOM_TOKEN, UNKNOWN_CONTRACT);
  assert.equal(r.tokenSymbol, 'CUST');
  assert.equal(r.tokenDecimals, 8);
  assert.equal(r.allowanceFormatted, '1.23456789');
  assert.equal(r.atRiskAmountFormatted, '1.23456789');
});

test('custom token that is not an ERC-20 -> AuditInvalidInput', async () => {
  await assert.rejects(() => run({ tokens: [CUSTOM_TOKEN] }, { nonErc20: [CUSTOM_TOKEN] }), AuditInvalidInput);
});

test('Multicall3 path uses one RPC request for the default scan; fallback works when Multicall3 reverts', async () => {
  const stats = { httpRequests: 0, multicalls: 0, individualCalls: 0, getCode: 0 };
  const opts = { stats, allowances: { [USDC + ':' + AERO_ROUTER]: MAX } };
  const a = await run({ spenders: [UNKNOWN_EOA] }, opts);
  assert.equal(a.meta.multicallUsed, true);
  assert.equal(stats.httpRequests, 1);
  assert.equal(stats.multicalls, 1);
  assert.equal(stats.individualCalls, 0);
  const stats2 = { httpRequests: 0, multicalls: 0, individualCalls: 0, getCode: 0 };
  const b = await run({ spenders: [UNKNOWN_EOA] }, { ...opts, stats: stats2, multicallFail: true });
  assert.equal(b.meta.multicallUsed, false);
  assert.ok(stats2.individualCalls >= TOKENS.length * (SPENDERS.length + 1));
  assert.deepEqual(b.allowances, a.allowances);
  assert.equal(b.verdict, a.verdict);
});

test('immutable cache: contract spender code + custom token metadata cached; EOAs not cached', async () => {
  const deps = fresh();
  await run({ spenders: [UNKNOWN_CONTRACT, UNKNOWN_EOA], tokens: [CUSTOM_TOKEN] }, {}, deps);
  assert.ok(deps.codeCache.get(8453, UNKNOWN_CONTRACT)?.isContract);
  assert.equal(deps.codeCache.get(8453, UNKNOWN_EOA), null);
  assert.equal(deps.metaCache.get(8453, CUSTOM_TOKEN)?.decimals, 8);
  const stats = { httpRequests: 0, multicalls: 0, individualCalls: 0, getCode: 0 };
  const again = await run({ spenders: [UNKNOWN_CONTRACT, UNKNOWN_EOA], tokens: [CUSTOM_TOKEN] }, { stats }, deps);
  assert.equal(stats.getCode, 1, 'only the EOA is re-checked');
  assert.ok(again.meta.cache.code.hits >= 1);
  assert.ok(again.meta.cache.tokenMeta.hits >= 1);
  assert.equal(row(again, CUSTOM_TOKEN, UNKNOWN_CONTRACT) ?? null, null);
});

test('RPC outage throws AuditUnavailable', async () => {
  await assert.rejects(() => run({}, { failAll: true }), AuditUnavailable);
});

test('formatUnits', () => {
  assert.equal(formatUnits(0n, 6), '0');
  assert.equal(formatUnits(1_500_000n, 6), '1.5');
  assert.equal(formatUnits(1n, 18), '0.000000000000000001');
  assert.equal(formatUnits(42n, 0), '42');
});
