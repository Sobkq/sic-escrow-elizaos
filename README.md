# @sic/plugin-elizaos

[![CI](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml/badge.svg)](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](package.json)

ElizaOS plugin that exposes SIC escrow task actions to an agent over MCP (stdio to the pinned local `sic-escrow-mcp`). Read-only and dry-run by default.

**Links:** [SIC escrow](https://github.com/siccfo/sic-escrow) · [Live task board](https://siccfo.github.io/sic-escrow/) · [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp)

Each action resolves the `sic_mcp` service from the ElizaOS runtime and calls exactly one `sic-escrow-mcp` tool. The MCP server owns the chain client, the dry-run default and the keys; the plugin never signs anything, and it adds its own client-side guards on top (tool allowlist, per-task and cumulative spend caps, Base mainnet gate for writes, secret redaction - see [Security](#security)).

## Install

Node.js 24+ and npm, from this directory (not published yet):

```bash
npm ci
```

Or run the published MCP server directly, without this checkout:

```bash
npx -y sic-escrow-mcp
```
<!-- claim: npx-sic-escrow-mcp -->

`sic-escrow-mcp` is a pinned dependency, so the plugin runs the copy in `node_modules` - no network fetch at call time. The server needs an RPC endpoint and escrow/USDC addresses; the same names can also come from ElizaOS character settings:

```bash
SIC_RPC_URL=http://127.0.0.1:8545                                        # Anvil, or a Base RPC endpoint
SIC_ESCROW_ADDRESS=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512             # fresh Anvil deploy
SIC_USDC_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3               # fresh Anvil deploy
```

<!-- claim: documented-addresses-well-formed -->

Chain 8453 (Base mainnet) additionally requires `SIC_MAINNET=true`.<!-- claim: mainnet-chain-id-8453 --> Full configuration, the actions table and role presets: [docs/usage.md](docs/usage.md).

## Quickstart

From this package's root (after `npm ci`; needs Foundry, `git` and network for the first setup - see [docs/demos.md](docs/demos.md)):

```bash
npm ci
npm run setup:demo   # first time only: upstream checkout + pinned Foundry deps
npm run demo
# inside the sic-escrow monorepo: npm run demo --prefix local/integrations/elizaos
```

It starts a fresh Anvil, deploys the unmodified upstream `script/DeployLocal.s.sol`, runs two agents (poster and worker) through `post -> claim -> submit -> accept`, shows two negative paths (each revert cause verified independently on-chain) and asserts exact USDC deltas against the on-chain fee. `npm run demo:edge` covers dispute/resolve, finalize, refund and cancel. Both accept `--no-write` (assertions run, artifacts stay untouched - CI-friendly). Details: [docs/demos.md](docs/demos.md).

## Security

- Read-only and dry-run by default; writes need `SIC_MCP_ALLOW_WRITES=true` and a signing key on the MCP server.
- Client-side guards before every MCP call: known `sic_*` tools only, `SIC_MCP_MAX_TASK_USDC` (default 5 USDC) per task, `SIC_MCP_MAX_TOTAL_USDC` (default 10 USDC) cumulative with an optional JSONL ledger (`SIC_SPEND_LEDGER`, fail-closed), Base mainnet gate for writes, secret redaction.<!-- claim: max-task-default-5 --><!-- claim: max-total-default-10 -->
- Redaction hides secret-looking env values and any 64-hex **env value** wherever they appear; an arbitrary 64-hex string in MCP output is not redacted unless it equals an env value.<!-- claim: redact-64hex-env-value --><!-- claim: redact-64hex-not-env --> Full boundary and known limits: [docs/security.md](docs/security.md).
- Private keys live only in the MCP server environment - never in this plugin, its config, its logs or its tests.
- The MCP child process gets only `SIC_*` variables plus a small system allowlist, never the agent's whole environment.

Found a vulnerability? See [SECURITY.md](SECURITY.md) - please don't open a public issue.

## Develop

```bash
npm test          # unit tests (mock MCP): actions, validation, lifecycle, guards, spend, runtime
npm run typecheck # tsc --noEmit
npm run build     # tsc -p tsconfig.build.json -> dist/ (plugin.js + .d.ts declarations)
npm run smoke:mcp # starts the real pinned MCP server, asserts tool names, writes logs/mcp-smoke.log
npm run svg -- logs/demo-transcript.log docs/demo.svg "npm run demo - SIC two-agent Anvil demo" # transcript -> terminal-style SVG
```

`npm run build` emits `dist/` (entry `dist/plugin.js`, types `dist/plugin.d.ts`); `npm run clean` removes it. `npm pack --dry-run` lists the tarball: `dist/`, `docs/`, `README.md`, `LICENSE`, `SECURITY.md`. npm always includes `package.json`, and the `prepack` hook rebuilds `dist/` before every pack or publish. CI matrix and package-content checks: [docs/demos.md](docs/demos.md#ci).
<!-- claim: readme-tarball-files --><!-- claim: prepack-builds -->

## License

[MIT](LICENSE) © SIC contributors
