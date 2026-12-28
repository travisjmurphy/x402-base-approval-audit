import { TOKENS, SPENDERS, MULTICALL3 } from '../built/registry.js';

export const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';
export const OWNER = '0x5555555555555555555555555555555555555555';
export const UNKNOWN_CONTRACT = '0x6666666666666666666666666666666666666666';
export const UNKNOWN_EOA = '0x3333333333333333333333333333333333333333';
export const CUSTOM_TOKEN = '0x7777777777777777777777777777777777777777';
export const OFAC_ADDR = '0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c'; // Tornado Cash (in bundled OFAC list)

export const USDC = TOKENS[0].address;
export const WETH = TOKENS[1].address;
export const PERMIT2 = SPENDERS[0].address;
export const AERO_ROUTER = SPENDERS.find((s) => s.name.startsWith('Aerodrome')).address;
export const MAX = (1n << 256n) - 1n;

const pad = (h) => h.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const u256 = (n) => '0x' + word(n);
const abiStr = (s) => {
  const hex = Buffer.from(s, 'utf8').toString('hex');
  return '0x' + pad('20') + word(Buffer.byteLength(s, 'utf8')) + hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0');
};

// Decode Multicall3 aggregate3 calldata into [{target, callData}]
export function decodeAggregate3Calldata(data) {
  const h = data.slice(2 + 8);
  const rd = (o) => BigInt('0x' + h.slice(o * 2, o * 2 + 64));
  const arrOff = Number(rd(0));
  const n = Number(rd(arrOff));
  const base = arrOff + 32;
  const out = [];
  for (let i = 0; i < n; i++) {
    const eo = base + Number(rd(base + i * 32));
    const target = '0x' + h.slice(eo * 2 + 24, eo * 2 + 64);
    const bo = eo + Number(rd(eo + 64));
    const len = Number(rd(bo));
    out.push({ target, callData: '0x' + h.slice((bo + 32) * 2, (bo + 32 + len) * 2) });
  }
  return out;
}

function encodeAggregate3Result(results) {
  const elems = results.map((r) => {
    const d = r.data.replace(/^0x/, '');
    const len = d.length / 2;
    return word(r.success ? 1 : 0) + word(0x40) + word(len) + d.padEnd(Math.ceil(len / 32) * 64, '0');
  });
  let offsets = '';
  let cur = results.length * 32;
  for (const e of elems) { offsets += word(cur); cur += e.length / 2; }
  return '0x' + word(0x20) + word(results.length) + offsets + elems.join('');
}

// Mock Base RPC.
// opts.allowances: { '<token>:<spender>': bigint } for OWNER
// opts.balances: { '<token>': bigint }
// opts.multicallFail: make Multicall3 eth_call revert
// opts.failAll: every RPC request fails (502)
export function makeMockRpcFetch(opts = {}) {
  const allowances = opts.allowances ?? {};
  const balances = opts.balances ?? {};
  const events = opts.events ?? [];
  const stats = opts.stats ?? { httpRequests: 0, multicalls: 0, individualCalls: 0, getCode: 0 };
  const eoaSet = new Set([UNKNOWN_EOA, ...(opts.eoas ?? [])].map((a) => a.toLowerCase()));
  const nonErc20 = new Set((opts.nonErc20 ?? []).map((a) => a.toLowerCase()));

  const tokenRead = (to, data) => {
    const sel = data.slice(0, 10);
    if (nonErc20.has(to)) return { success: false, data: '0x' };
    if (sel === '0x70a08231') return { success: true, data: u256(balances[to] ?? 0n) };
    if (sel === '0xdd62ed3e') {
      const spender = '0x' + data.slice(10 + 64 + 24, 10 + 128);
      return { success: true, data: u256(allowances[to + ':' + spender] ?? 0n) };
    }
    if (sel === '0x95d89b41') return { success: true, data: abiStr(to === CUSTOM_TOKEN ? 'CUST' : 'TOK') };
    if (sel === '0x313ce567') return { success: true, data: u256(to === CUSTOM_TOKEN ? 8 : 18) };
    return { success: false, data: '0x' };
  };

  const handleOne = (call) => {
    const { id, method, params = [] } = call;
    if (method === 'eth_getCode') {
      stats.getCode++;
      const addr = String(params[0] || '').toLowerCase();
      if (eoaSet.has(addr)) return { jsonrpc: '2.0', id, result: '0x' };
      return { jsonrpc: '2.0', id, result: '0x6080604052600080fd6000' };
    }
    if (method === 'eth_call') {
      const tx = params[0] || {};
      const to = String(tx.to || '').toLowerCase();
      const data = String(tx.data || '0x').toLowerCase();
      if (to === MULTICALL3) {
        stats.multicalls++;
        if (opts.multicallFail) return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } };
        const inner = decodeAggregate3Calldata(data);
        return { jsonrpc: '2.0', id, result: encodeAggregate3Result(inner.map((c) => tokenRead(c.target, c.callData))) };
      }
      stats.individualCalls++;
      const r = tokenRead(to, data);
      if (!r.success) return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } };
      return { jsonrpc: '2.0', id, result: r.data };
    }
    return { jsonrpc: '2.0', id, result: '0x0' };
  };

  return async (_url, init) => {
    stats.httpRequests++;
    events.push('rpc');
    if (opts.failAll) return new Response('RPC DOWN', { status: 502 });
    const body = JSON.parse(String(init?.body || '{}'));
    if (Array.isArray(body)) return new Response(JSON.stringify(body.map(handleOne)), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(handleOne(body)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

export function makeMockFacilitator(opts = {}) {
  const events = opts.events ?? [];
  const state = { verifyCalls: 0, settleCalls: 0 };
  return {
    state,
    client: {
      url: 'https://facilitator.test',
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], extensions: ['bazaar'], signers: {} }),
      verify: async () => {
        state.verifyCalls++;
        events.push('verify');
        if (opts.verifyInvalid) return { isValid: false, invalidReason: 'invalid_signature' };
        return { isValid: true, payer: '0x9999999999999999999999999999999999999999' };
      },
      settle: async () => {
        state.settleCalls++;
        events.push('settle');
        return { success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:8453', payer: '0x9999999999999999999999999999999999999999' };
      },
    },
  };
}

export function makePaymentHeader(paymentRequiredHeader) {
  const pr = JSON.parse(Buffer.from(paymentRequiredHeader, 'base64').toString('utf8'));
  const req = pr.accepts[0];
  const payload = {
    x402Version: 2,
    resource: pr.resource,
    accepted: req,
    payload: {
      signature: '0x' + '11'.repeat(65),
      authorization: {
        from: '0x9999999999999999999999999999999999999999',
        to: req.payTo,
        value: req.amount,
        validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: '0x' + '22'.repeat(32),
      },
    },
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}
