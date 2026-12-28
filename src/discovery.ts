// 100/100 x402-preflight discovery documents + strict CORS headers.
import { BASE_CAIP2, BASE_USDC, PRICE, SERVICE, SERVICE_TITLE, VERSION } from './config.js';
import { EXAMPLE_OWNER } from './audit.js';
import { SPENDERS, TOKENS } from './registry.js';
import { receiptAdvertisement, type ReceiptSigner } from './receipt.js';

export const PAID_PATH = '/v1/approval-audit';
export const PAID_PATHS = { approvalAudit: PAID_PATH } as const;
export const TOOL_NAME = 'audit_wallet_approvals';

export const CORS_EXPOSE_HEADERS = [
  'PAYMENT-REQUIRED',
  'PAYMENT-RESPONSE',
  'X-PAYMENT-RESPONSE',
  'X-Guard-Receipt-Signature',
  'X-Guard-Receipt-Key-Id',
  'X-Guard-Receipt-Timestamp',
].join(', ');

export const CORS_ALLOW_HEADERS = [
  'Content-Type',
  'Authorization',
  'PAYMENT-SIGNATURE',
  'X-PAYMENT',
  'X-Requested-With',
].join(', ');

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
  'Access-Control-Expose-Headers': CORS_EXPOSE_HEADERS,
};

export function corsPreflightResponse(): Response {
  return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' } });
}

export function applyCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const ADDR_SCHEMA = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };
const USDC = TOKENS[0]!.address;
const AERO_ROUTER = SPENDERS.find((s) => s.name.startsWith('Aerodrome'))!.address;

export const DESCRIPTION = 'Base wallet token allowance & revoke-calldata scanner: reads ERC-20 allowance(owner, spender) and balanceOf for ' + TOKENS.length + ' bundled Base tokens x ' + SPENDERS.length + ' canonical Base spenders (plus custom tokens/spenders) in 1-2 direct Base RPC calls via Multicall3, screens owner/spenders against the bundled OFAC SDN list, classifies each active allowance SAFE/WARN/HIGH_RISK (unlimited approvals, EOA spenders, unknown spenders, sanctioned spenders), and returns ready-to-sign approve(spender, 0) revoke calldata for every flagged allowance.';

export const TOOL = {
  name: TOOL_NAME,
  path: PAID_PATH,
  priceUsd: PRICE.usd,
  amountAtomic: PRICE.atomic,
  description: DESCRIPTION,
  inputExample: { owner: EXAMPLE_OWNER },
  inputSchema: {
    type: 'object',
    properties: {
      owner: { ...ADDR_SCHEMA, description: 'Base wallet address whose ERC-20 allowances to audit (0x + 40 hex). Bare GET without owner uses the example address ' + EXAMPLE_OWNER + '.' },
      tokens: { type: 'array', items: { type: 'string' }, description: 'Optional extra ERC-20 addresses or registry symbols (' + TOKENS.map((t) => t.symbol).join(', ') + ') added to the bundled token registry.' },
      spenders: { type: 'array', items: ADDR_SCHEMA, description: 'Optional extra spender addresses checked alongside the bundled spender registry (or instead of it with replaceDefaults=true).' },
      includeZeroAllowances: { type: 'boolean', description: 'Include zero allowances in the output (default false, keeps JSON compact).' },
      replaceDefaults: { type: 'boolean', description: 'If true, scan only the spenders you pass instead of the bundled spender registry (default false).' },
    },
    required: ['owner'],
  },
  outputExample: {
    verdict: 'WARN',
    owner: EXAMPLE_OWNER,
    ownerSanctioned: false,
    chain: 'base',
    chainId: 8453,
    totalPairsChecked: TOKENS.length * SPENDERS.length,
    activeAllowancesCount: 1,
    flaggedCount: 1,
    highRiskCount: 0,
    warnCount: 1,
    allowances: [{ token: USDC, tokenSymbol: 'USDC', spender: AERO_ROUTER, spenderName: 'Aerodrome Router (Base)', unlimited: true, riskLevel: 'WARN', reasonCodes: ['UNLIMITED_APPROVAL_CANONICAL_SPENDER'] }],
    revokeBatch: [{ chainId: 8453, to: USDC, data: '0x095ea7b3' + AERO_ROUTER.slice(2).padStart(64, '0') + '0'.repeat(64), value: '0x0', method: 'approve(address,uint256)' }],
  },
} as const;

export const ALL_TOOLS = [TOOL];

export function buildWellKnownX402(origin: string, payTo: string, signer: ReceiptSigner) {
  const resources = ALL_TOOLS.map((t) => ({
    url: origin + t.path,
    method: 'POST',
    methods: ['POST', 'GET'],
    description: t.description,
    accepts: [
      {
        scheme: 'exact',
        network: BASE_CAIP2,
        amount: t.amountAtomic,
        asset: BASE_USDC,
        payTo,
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
      },
    ],
  }));
  return {
    version: 1,
    x402Version: 2,
    service: {
      name: SERVICE,
      title: SERVICE_TITLE,
      version: VERSION,
      description: 'Base wallet token allowance & revoke-calldata scanner for AI agents.',
      chain: 'base',
      chainId: 8453,
    },
    resources,
    receiptSigning: receiptAdvertisement(signer),
  };
}

export function buildMcpToolsList() {
  return ALL_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

export function buildWellKnownMcp(origin: string) {
  return {
    name: SERVICE,
    title: SERVICE_TITLE,
    version: VERSION,
    protocolVersion: '2025-03-26',
    description: 'Base wallet approval auditor exposing ' + TOOL_NAME + ' via MCP (stdio + HTTP JSON-RPC) and the x402 v2 paid endpoint ' + PAID_PATH + '.',
    endpoint: origin + '/mcp',
    transport: {
      type: 'streamable-http',
      url: origin + '/mcp',
      stdio: { command: 'npx', args: ['-y', SERVICE] },
    },
    payment: { protocol: 'x402', version: 2, network: BASE_CAIP2, asset: BASE_USDC, manifest: origin + '/.well-known/x402.json' },
    capabilities: { tools: { listChanged: false } },
    tools: buildMcpToolsList(),
  };
}

export function buildMcpServerCard(origin: string) {
  return {
    serverInfo: { name: SERVICE, title: SERVICE_TITLE, version: VERSION },
    protocolVersion: '2025-03-26',
    transport: 'http',
    endpoint: origin + '/mcp',
    documentation: origin + '/llms.txt',
    openapi: origin + '/openapi.json',
    x402: origin + '/.well-known/x402.json',
    authentication: { type: 'x402', network: BASE_CAIP2, asset: BASE_USDC },
    tools: buildMcpToolsList(),
  };
}

export function buildOpenApi(origin: string) {
  const t = TOOL;
  const queryParams = Object.entries(t.inputSchema.properties).map(([name, prop]: [string, any]) => ({
    name, in: 'query', required: false, description: prop.description || name, schema: { type: 'string' },
  }));
  const commonResponses = {
    '200': {
      description: 'Approval audit result (paid)',
      headers: {
        'PAYMENT-RESPONSE': { description: 'x402 v2 settlement receipt', schema: { type: 'string' } },
        'X-Guard-Receipt-Signature': { description: 'Optional Ed25519 receipt signature', schema: { type: 'string' } },
      },
      content: { 'application/json': { schema: { type: 'object' }, example: t.outputExample } },
    },
    '400': { description: 'Invalid input (free; $0 charged)' },
    '402': { description: 'Payment Required (x402 v2)', headers: { 'PAYMENT-REQUIRED': { description: 'Base64-encoded x402 v2 challenge', schema: { type: 'string' } } } },
    '503': { description: 'Fail-closed on upstream Base RPC error or missing X402_PAY_TO ($0 settled)' },
  };
  const paymentInfo = { price: { mode: 'fixed', currency: 'USD', amount: t.priceUsd }, protocols: [{ x402: { network: BASE_CAIP2, asset: BASE_USDC, amount: t.amountAtomic } }] };
  return {
    openapi: '3.1.0',
    info: { title: SERVICE_TITLE, version: VERSION, description: DESCRIPTION + ' Fail-closed HTTP 503 with $0 settled on RPC failure.' },
    servers: [{ url: origin }],
    paths: {
      '/health': { get: { operationId: 'health', summary: 'Free health check', responses: { '200': { description: 'OK' } } } },
      '/.well-known/x402.json': { get: { operationId: 'well_known_x402', summary: 'x402 v2 discovery manifest', responses: { '200': { description: 'x402 discovery manifest JSON' } } } },
      '/.well-known/mcp.json': { get: { operationId: 'well_known_mcp', summary: 'MCP discovery manifest', responses: { '200': { description: 'MCP manifest JSON' } } } },
      '/mcp': { post: { operationId: 'mcp_jsonrpc', summary: 'MCP JSON-RPC 2.0 endpoint (initialize, tools/list, tools/call)', responses: { '200': { description: 'JSON-RPC 2.0 response' } } } },
      [t.path]: {
        get: { operationId: t.name + '_get', summary: t.name + ' (GET)', description: t.description, parameters: queryParams, 'x-payment-info': paymentInfo, responses: commonResponses },
        post: { operationId: t.name + '_post', summary: t.name + ' (POST JSON)', description: t.description, requestBody: { required: false, content: { 'application/json': { schema: t.inputSchema, example: t.inputExample } } }, 'x-payment-info': paymentInfo, responses: commonResponses },
      },
    },
  };
}

export function buildLlmsTxt(origin: string) {
  return [
    '# ' + SERVICE_TITLE,
    '',
    '> Base wallet token allowance & revoke-calldata scanner (Cloudflare Worker x402 v2 + MCP server). 100% direct Base RPC (Multicall3 aggregate3, eth_call, eth_getCode) + statically bundled OFAC SDN list. Zero third-party APIs.',
    '',
    '## Discovery',
    '- x402 Manifest: ' + origin + '/.well-known/x402.json',
    '- MCP Manifest: ' + origin + '/.well-known/mcp.json',
    '- MCP Server Card: ' + origin + '/.well-known/mcp/server-card.json',
    '- OpenAPI 3.1: ' + origin + '/openapi.json',
    '- Example Payloads: ' + origin + '/example',
    '- Health: ' + origin + '/health',
    '',
    '## Paid x402 v2 Endpoint (Base USDC, eip155:8453)',
    '- POST/GET ' + origin + PAID_PATH + ' ($' + PRICE.usd + ' / ' + PRICE.atomic + ' atomic USDC) -- ' + DESCRIPTION,
    '',
    '## MCP Tools (stdio & POST /mcp)',
    '- ' + TOOL_NAME + ': ' + DESCRIPTION,
    '',
    '## Risk levels',
    '- HIGH_RISK: spender is OFAC-sanctioned, spender is an EOA, unlimited allowance to an unknown contract, or bounded allowance to an unknown contract with non-zero at-risk balance.',
    '- WARN: unlimited allowance to a known canonical spender, or bounded allowance to an unknown contract with zero balance.',
    '- SAFE: bounded allowance to a known canonical spender.',
    '',
    '## Settlement & Fail-Closed Rules',
    '- Invalid input returns a free HTTP 400 ($0 charged).',
    '- Payment is verified upfront via EIP-3009 and settled ONLY after a valid fresh JSON result is produced.',
    '- Upstream Base RPC failures return HTTP 503 with charged: false, settled: false ($0 settled).',
    '',
  ].join('\n');
}

export function buildExample() {
  return {
    note: 'Illustrative request and response shapes; not live results.',
    endpoints: {
      approvalAudit: { method: 'POST', path: PAID_PATH, priceUsd: PRICE.usd, input: TOOL.inputExample, outputShape: TOOL.outputExample },
    },
    registries: {
      tokens: TOKENS,
      spenders: SPENDERS,
    },
  };
}
