import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { handleMcpJsonRpc } from '../built/mcp-core.js';
import { AERO_ROUTER, MAX, OWNER, USDC, makeMockRpcFetch } from './helpers.mjs';

test('stdio MCP binary handles initialize, tools/list, ping, and tools/call validation over real stdin/stdout', async () => {
  const child = spawn(process.execPath, ['built/mcp-stdio.js'], { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });
  const lines = [];
  const waiters = [];
  rl.on('line', (line) => { const parsed = JSON.parse(line); if (waiters.length) waiters.shift()(parsed); else lines.push(parsed); });
  const nextMsg = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiters.push(r)));
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } });
    const r1 = await nextMsg();
    assert.equal(r1.result.serverInfo.name, 'x402-base-approval-audit');
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual((await nextMsg()).result.tools.map((t) => t.name), ['audit_wallet_approvals']);
    send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    assert.deepEqual((await nextMsg()).result, {});
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'audit_wallet_approvals', arguments: { owner: 'invalid' } } });
    const r4 = await nextMsg();
    assert.equal(r4.result.isError, true);
    assert.ok(r4.result.content[0].text.includes('INVALID_INPUT'));
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'audit_wallet_approvals', arguments: {} } });
    const r5 = await nextMsg();
    assert.equal(r5.result.isError, true, 'owner required over MCP');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('mcp-core stdio mode executes audit_wallet_approvals against mock Base RPC', async () => {
  const runtime = { mode: 'stdio', rpcUrls: ['https://rpc.test'], fetchImpl: makeMockRpcFetch({ allowances: { [USDC + ':' + AERO_ROUTER]: MAX } }) };
  const res = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'audit_wallet_approvals', arguments: { owner: OWNER } } }, runtime);
  assert.equal(res.result.isError, false, res.result.content[0].text);
  assert.equal(res.result.structuredContent.verdict, 'WARN');
  assert.equal(res.result.structuredContent.revokeBatch.length, 1);
  const unknown = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope', arguments: {} } }, runtime);
  assert.equal(unknown.result.isError, true);
});
