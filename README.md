# x402-base-approval-audit

**Base Wallet Token Allowance & Revoke-Calldata Scanner**: a standalone **Cloudflare Worker (x402 v2) + MCP server (stdio & HTTP JSON-RPC)** for AI agents that hold or trade tokens on Base.

Given a Base wallet (`owner`), it reads every ERC-20 `allowance(owner, spender)` and `balanceOf(owner)` across a bundled registry of Base tokens and canonical Base spenders (plus any custom tokens/spenders you pass), screens the owner and spenders against a bundled OFAC SDN snapshot, classifies each active allowance `SAFE` / `WARN` / `HIGH_RISK`, and returns exact, ready-to-sign `approve(spender, 0)` revoke calldata for every flagged allowance.

- **100% direct Base RPC**: Multicall3 `aggregate3` (`0xcA11bde05977b3631167028862bE2a173976CA11`) batches all allowance/balance/metadata reads into **one `eth_call`**, with automatic fallback to chunked individual `eth_call`s if Multicall3 fails. Non-registry spenders are classified with `eth_getCode`. Sanctions come from a statically bundled 127-address OFAC SDN snapshot. Zero third-party HTTP APIs.
- **100/100 `x402-preflight` discovery score**: serves `/.well-known/x402.json`, `/.well-known/x402`, `/.well-known/mcp.json`, `/.well-known/mcp/server-card.json`, `/openapi.json`, `/llms.txt`, `/example`, `/health`, and CORS `Access-Control-Expose-Headers`.
- **All 4 v1.1 hooks**:
  1. Immutable caches: custom-token `symbol`/`decimals` and contract bytecode info for spenders. Allowances, balances and EOA results are never cached.
  2. Fail-closed **HTTP 503** with `$0` settled (`charged: false, settled: false`) on upstream Base RPC failure or unset/invalid `X402_PAY_TO`.
  3. Explicit post-fetch settlement: free `400` validation -> `402` v2 challenge -> upfront EIP-3009 `/verify` -> Base RPC scan -> `/settle` ONLY after a valid fresh JSON result.
  4. Optional Ed25519 signed receipt headers (`X-Guard-Receipt-Signature`, `X-Guard-Receipt-Key-Id`, `X-Guard-Receipt-Timestamp`), public key advertised in `/.well-known/x402.json` and `/.well-known/x402`.

## Paid endpoint & MCP tool

| HTTP route (`POST` & `GET`) | MCP tool | Price (Base USDC `eip155:8453`) |
| --- | --- | --- |
| `/v1/approval-audit` | `audit_wallet_approvals` | `$0.005` (`5000` atomic) |

### Inputs

| Field | Type | Notes |
| --- | --- | --- |
| `owner` | address | Required for MCP. On the paid HTTP route a bare `GET` (no `owner`) uses the example address `0x000000000000000000000000000000000000dEaD` so x402 probes get the `402` challenge. |
| `tokens` | array of addresses or symbols | Optional extra ERC-20s added to the bundled token registry. Symbols: `USDC, WETH, cbBTC, cbETH, AERO, USDbC, DAI, EURC, DEGEN, VIRTUAL, wstETH`. On `GET`, comma-separated. |
| `spenders` | array of addresses | Optional extra spenders checked alongside the bundled spender registry. On `GET`, comma-separated. |
| `replaceDefaults` | boolean | If `true`, scan only the `spenders` you pass (default `false`). |
| `includeZeroAllowances` | boolean | Include zero allowances (default `false`, keeps the JSON compact). |

Limits: at most 25 tokens and 30 spenders per scan. A custom token that does not respond as an ERC-20 returns a free `400` and is not charged.

### Bundled registries (every address verified live on Base mainnet, see `smoke-results/registry-verification.json`)

- **Tokens (11)**: USDC, WETH, cbBTC, cbETH, AERO, USDbC, DAI, EURC, DEGEN, VIRTUAL, wstETH (checked with `eth_getCode` + `symbol()` + `decimals()`).
- **Spenders (12)**: Permit2, Uniswap Universal Router (3 Base deployments), Uniswap V3 SwapRouter02, Aerodrome Router, Aave V3 Pool, 1inch Aggregation Router v6, 0x Exchange Proxy, 0x AllowanceHolder, Odos Router v2, KyberSwap MetaAggregationRouterV2 (checked with `eth_getCode`).
- **Multicall3**: verified with `eth_getCode` and a live `aggregate3` call.

### Risk classification (per active allowance, `allowance > 0`)

`atRiskAmount = min(balance, allowance)`. Unlimited means `allowance >= 2^255`.

| Level | When |
| --- | --- |
| `HIGH_RISK` | Spender is OFAC-sanctioned (`OFAC_SANCTIONED_SPENDER`), spender is an EOA (`SPENDER_IS_EOA`), unlimited allowance to an unknown contract (`UNLIMITED_APPROVAL_UNKNOWN_SPENDER`), or bounded allowance to an unknown contract with non-zero at-risk amount (`UNKNOWN_SPENDER_WITH_EXPOSURE`). |
| `WARN` | Unlimited allowance to a known canonical spender (`UNLIMITED_APPROVAL_CANONICAL_SPENDER`), or bounded allowance to an unknown contract with zero balance (`BOUNDED_APPROVAL_UNKNOWN_SPENDER`). |
| `SAFE` | Bounded allowance to a known canonical spender. |

Top-level `verdict` is the worst allowance level, or `HIGH_RISK` if the owner itself is OFAC-sanctioned (`ownerSanctioned: true`).

Each flagged allowance (`WARN` or `HIGH_RISK`) includes:

```json
"revokeTx": {
  "chainId": 8453,
  "from": "<owner>",
  "to": "<token>",
  "data": "0x095ea7b3<spender padded to 32 bytes><32 zero bytes>",
  "value": "0x0",
  "method": "approve(address,uint256)",
  "args": { "spender": "<spender>", "amount": "0" }
}
```

`revokeBatch` lists the same transactions together. They are unsigned; the owner reviews and signs them. Note: Permit2's internal per-spender allowances are not ERC-20 allowances, so the scan reports the ERC-20 allowance to Permit2 itself.

### Output (top level)

`{ verdict, owner, ownerSanctioned, chain: "base", chainId: 8453, reasonCodes, scannedTokens, scannedSpenders, totalPairsChecked, activeAllowancesCount, flaggedCount, highRiskCount, warnCount, safeCount, allowances[], revokeBatch[], sanctions, checkedAt, meta: { multicallUsed, rpcUsed, rpcRequests, cache, ... } }`

## Copy-paste MCP client config (local stdio, `$0`, direct Base RPC)

The stdio server runs `audit_wallet_approvals` locally against Base public RPC (or your own `BASE_RPC_URL`) with no payment. This package is not published to npm; build it with `npm install && npm run build` and point the client at `built/mcp-stdio.js`.

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "x402-base-approval-audit": {
      "command": "node",
      "args": ["/path/to/x402-base-approval-audit/built/mcp-stdio.js"],
      "env": { "BASE_RPC_URL": "https://mainnet.base.org" }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "x402-base-approval-audit": {
      "command": "node",
      "args": ["/path/to/x402-base-approval-audit/built/mcp-stdio.js"]
    }
  }
}
```

### Try it from the shell

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"audit_wallet_approvals","arguments":{"owner":"0x2f00007aa800286e002f7600a500cd924d00d359"}}}' | node built/mcp-stdio.js
```

The remote `POST /mcp` endpoint serves `initialize`, `tools/list` and discovery; `tools/call` there returns guidance to pay the x402 endpoint `/v1/approval-audit`.

## x402 HTTP examples

```bash
# 1. Free discovery
curl -s https://YOUR_WORKER_DOMAIN/.well-known/x402.json | jq .
curl -s https://YOUR_WORKER_DOMAIN/.well-known/mcp.json | jq .
curl -s https://YOUR_WORKER_DOMAIN/openapi.json | jq .

# 2. Probe the 402 v2 challenge (bare GET uses the example owner)
curl -i https://YOUR_WORKER_DOMAIN/v1/approval-audit

# 3. Paid audit (attach the PAYMENT-SIGNATURE header from an x402 v2 client)
curl -s -X POST https://YOUR_WORKER_DOMAIN/v1/approval-audit \
  -H "Content-Type: application/json" \
  -H "PAYMENT-SIGNATURE: <base64-x402-v2-payload>" \
  -d '{"owner":"0x2f00007aa800286e002f7600a500cd924d00d359","spenders":["0x000000000000000000000000000000000000bEEF"]}'

# 4. Same via GET query string
curl -s "https://YOUR_WORKER_DOMAIN/v1/approval-audit?owner=0x2f00007aa800286e002f7600a500cd924d00d359&includeZeroAllowances=false" \
  -H "PAYMENT-SIGNATURE: <base64-x402-v2-payload>"
```

## Worker configuration (Cloudflare)

No payout address is hardcoded in `src/` or `wrangler.toml`. The Worker **fails closed with HTTP 503** unless `X402_PAY_TO` is set to a valid non-zero EVM address.

```bash
# Required (example active staging wallet)
wrangler secret put X402_PAY_TO   # e.g. 0x26abdbd6cfc29e49dae97643ea979677744a6866

# Optional
wrangler secret put BASE_RPC_URL                 # comma-separated https Base RPC URLs
wrangler secret put CDP_API_KEY_ID               # Coinbase CDP facilitator auth
wrangler secret put CDP_API_KEY_SECRET           # Coinbase CDP facilitator auth
wrangler secret put RECEIPT_SIGNING_PRIVATE_KEY  # 32-byte Ed25519 seed or 48-byte PKCS8 (hex/base64)
wrangler secret put RECEIPT_SIGNING_KEY_ID       # optional key id label
```

## Local development & testing

```bash
npm install
npm test                 # 28 unit tests (classification, revoke encoding, Multicall3 + fallback, cache, x402 v2, settlement, receipts, stdio/HTTP MCP)
npm run typecheck        # strict TypeScript check
npm run check:runtime    # wrangler dry-run bundle check + local workerd + x402-preflight audit
npm run verify:registry  # live read-only check of every bundled address on Base
npm run smoke:live       # read-only live Base mainnet smoke tests (0 spend)
npm run scan:secrets     # policy & secret scan
```

`npm run check:runtime` imports the local `x402-preflight` auditor from `/workspace/onchain/x402-preflight/src/auditor.js`; the Worker and MCP server themselves have no dependency outside this folder.

## License

MIT, `Copyright (c) 2026 LOUDTZU`. See `LICENSE`.
