# @sic/plugin-elizaos

[![CI](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml/badge.svg)](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](package.json)

ElizaOS plugin that exposes SIC escrow as 15 agent actions over MCP (stdio, pinned to `sic-escrow-mcp`). Read-only and dry-run by default; writes are opt-in and gated.

**Links:** [SIC escrow](https://github.com/siccfo/sic-escrow) · [Live task board](https://siccfo.github.io/sic-escrow/) · [`sic-escrow-mcp` (npm)](https://www.npmjs.com/package/sic-escrow-mcp)

## Start here (5 min, reviewer)

**No bounty self-claim on-chain; no mainnet transaction submitted by this submission.**

**One command** (Node 24+, Git, Foundry; network access on the first run): two ElizaOS `AgentRuntime` agents post, claim, submit and get paid on a fresh local Anvil.

```bash
git clone https://github.com/Sobkq/sic-escrow-elizaos.git && cd sic-escrow-elizaos && npm ci && npm run demo:eliza
```

Key output lines (transaction hashes shortened; full [transcript](logs/demo-eliza-transcript.log)):

```text
sic-poster -> SIC_POST_TASK: tx 0x... status ok
sic-worker -> SIC_CLAIM_TASK: tx 0x... status Assigned
sic-worker -> SIC_SUBMIT_RESULT: tx 0x... status Submitted
sic-poster -> SIC_ACCEPT_TASK: tx 0x... status Accepted
assert poster delta: expected -1.000000 got -1.000000 OK
assert worker delta: expected 0.995000 got 0.995000 OK
assert treasury delta: expected 0.005000 got 0.005000 OK
ALL ASSERTIONS PASSED
```

No LLM: the script picks each action ([details](#elizaos-runtime-demo)).

Optional further checks:

1. **Verify (no Foundry, quick check):** builds, runs unit/plugin/script/docs tests (mock MCP; does not include `test:invariants`/`test:consumer`) and confirms the real pinned MCP exposes exactly 15 tools over stdio. Expected: tests pass and smoke prints `SMOKE OK`.
   - Fresh clone: `git clone https://github.com/Sobkq/sic-escrow-elizaos.git && cd sic-escrow-elizaos && npm ci && npm run build && npm test && npm run smoke:mcp`
   - Existing clone: `npm ci && npm run build && npm test && npm run smoke:mcp`
   - Full proof follow-up: `npm run test:invariants`
2. **MCP and contract demos (no ElizaOS runtime):** after `npm ci`, run one-time `npm run setup:demo` (Node+git+network), then `npm run demo` or `npm run demo:edge` (Node+Foundry, no network after setup). Expected: `ALL ASSERTIONS PASSED` / `ALL EDGE SCENARIOS PASSED`.
3. **Evidence:** [PR #131](https://github.com/siccfo/sic-escrow/pull/131) · CI: [ci.yml workflow](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml) · transcripts/SVGs: [`logs/demo-transcript.log`](logs/demo-transcript.log), [`logs/demo-edge-transcript.log`](logs/demo-edge-transcript.log), [docs/demo.svg](docs/demo.svg), [docs/demo-edge.svg](docs/demo-edge.svg). Zero-key mainnet read (no tx): see [mainnet check](#zero-key-read-only-mainnet-check-networkregistry-required).

## ElizaOS runtime demo

```bash
npm ci && npm run demo:eliza
```

Two real ElizaOS `AgentRuntime` instances (poster and worker) load this plugin and settle a 1 USDC task through its actions on a fresh local Anvil: post, claim, submit, accept, then exact balance asserts. No LLM key is used: the script chooses each action and its parameters, and the runtime uses a no-persistence database adapter. Needs Node 24+, Git, Foundry and network access on the first run. Transcript: [logs/demo-eliza-transcript.log](logs/demo-eliza-transcript.log). Tested with Foundry 1.7.1 and 1.11.0.

![Two ElizaOS runtimes settle one SIC task through plugin actions](docs/demo-eliza.svg)

## What it does

- 15/15 SIC MCP actions exposed, 1:1 with `sic-escrow-mcp` tools: `sic_read_task`, `sic_list_tasks`, `sic_quote`, `sic_config`, `sic_preview_resolve`, `sic_post_task`, `sic_assign_worker`, `sic_claim`, `sic_submit`, `sic_accept`, `sic_dispute`, `sic_refund`, `sic_cancel`, `sic_finalize`, `sic_resolve`.
- Each action resolves the `sic_mcp` service from the ElizaOS runtime and calls one MCP tool. The MCP server owns the chain client, the dry-run default and the keys; this plugin never signs anything.
- Client-side guards before MCP calls: known `sic_*` tool allowlist, per-task spend cap, cumulative `sic_post_task` spend cap (optional JSONL ledger, fail-closed), Base mainnet write gate, and secret redaction. Details: [Security](#security) and [docs/security.md](docs/security.md).

## Plugin integration proof

- Plugin entry/factory: [`src/plugin.ts`](src/plugin.ts) exports `createSicPlugin({ role })` and the default `sicPlugin` (`role: "all"`, 15 actions). Roles: `read-only` (5), `worker` (8), `poster` (12), `arbiter` (6), `all` (15); unknown role throws.
- MCP service: [`src/service.ts`](src/service.ts) (`SicMcpService`) starts the pinned stdio MCP client, merges a safe subset of character settings (`SIC_RPC_URL`, `SIC_ESCROW_ADDRESS`, `SIC_USDC_ADDRESS`) over `process.env` (security controls and `SIC_PRIVATE_KEY` never read from settings), and routes calls through guards.
- MCP transport/env: [`src/mcp.ts`](src/mcp.ts) spawns the pinned local `sic-escrow-mcp` (`node_modules`, not `npx`) with an explicit allowlist of SIC config env vars (`SIC_CHILD_ENV`) plus a small system/proxy allowlist (not a `SIC_*` prefix passthrough), redacted stderr, and a bounded call timeout.
- Tests (mock MCP / unit+plugin/script+docs layer): `npm test` runs `test/*.test.ts` and `test/scripts/*.test.ts` (actions, guards, spend/ledger, runtime/lifecycle, timeouts/locks, docs claims, SVG/transcript, script/e2e helpers). `npm run test:invariants` runs `test/invariants/*.test.ts` (spend/ledger/settle, mainnet-gate/redaction, real-runtime invariants). `npm test` does **not** run `test:invariants` or `test:consumer`.
- MCP smoke: [`scripts/mcp-smoke.mjs`](scripts/mcp-smoke.mjs) starts the real pinned `sic-escrow-mcp` over stdio, calls `tools/list` only (no tool calls, no RPC, no key), and fails on any missing or extra tool vs the expected 15-tool surface. Requires `npm run build` first (`dist/`).

## Verify (no Foundry, requires Node+git+network for clone/npm ci)

Prereqs: Node.js 24+, `git`, network access. No Foundry, no chain, no keys.

```bash
git clone https://github.com/Sobkq/sic-escrow-elizaos.git && cd sic-escrow-elizaos && npm ci && npm run build && npm test && npm run smoke:mcp
```

What this proves: the plugin builds, the unit/plugin/action test suite passes (mock MCP; `npm test` does **not** run `test:invariants` or `test:consumer`), and `smoke:mcp` confirms the real pinned MCP server exposes exactly the expected 15 tools over stdio.

## Full Anvil demo (MCP + contract, local chain)

This is an **MCP + contract demo on local Anvil**. It runs the real pinned `sic-escrow-mcp` server and the unmodified upstream SIC contracts on a fresh local Anvil (chain 31337), using public Foundry Anvil dev keys only. It calls the MCP server directly; the [ElizaOS runtime demo](#elizaos-runtime-demo) goes through the plugin actions.

Prereqs:
- `npm run setup:demo` (one-time): Node.js 24+, `git`, network access. Clones upstream `siccfo/sic-escrow` (pinned commit `748dba1`) into `work/upstream/sic-escrow` and pins its Foundry deps.
- `npm run demo` / `npm run demo:edge`: Node.js 24+ and Foundry (`cast`, `anvil`, `forge`) in `PATH`; no network after setup.

One-time setup (from a fresh clone; skip `npm ci` if already installed):

```bash
npm ci                  # once per clone
npm run setup:demo      # one-time: upstream checkout + pinned Foundry deps
```

Command: `npm run demo` (after one-time `npm run setup:demo`). Happy path (`post -> claim -> submit -> accept`, two signer/MCP processes (poster, worker), exact USDC deltas, negative paths):

```bash
npm run demo
```

Edge scenarios (dispute/resolve, finalize, refund, cancel):

```bash
npm run demo:edge
```

Both accept `--no-write` (assertions still run; tracked transcripts/SVGs stay untouched). Details: [docs/demos.md](docs/demos.md).

## Proof (real Anvil run)

![Two signer/MCP processes (poster, worker) Anvil demo: post, claim, submit, accept with exact USDC deltas](docs/demo.svg)

![Edge-scenario demo: dispute/resolve, finalize, refund, cancel](docs/demo-edge.svg)

Key lines (from [`logs/demo-transcript.log`](logs/demo-transcript.log), real run):

```text
step post: poster -> sic_post_task (open task, 1 USDC, worker claims next)
step claim: worker -> sic_claim
step submit: worker -> sic_submit
step accept: poster -> sic_accept
assert poster delta: expected -1.000000 got -1.000000 OK
assert worker delta: expected 0.995000 got 0.995000 OK
assert treasury delta: expected 0.005000 got 0.005000 OK
ALL ASSERTIONS PASSED
```

Edge-scenario key lines (from [`logs/demo-edge-transcript.log`](logs/demo-edge-transcript.log), real run; shows dispute/resolve, finalize, refund, cancel):

```text
  dispute taskId 1 tx 0x876a89198289f176dc1a241965f11455798ad30a9e12f6e7e39dafcce28ee6b1 status Disputed
  resolve taskId 1 tx 0x1bcb1d4d6b49a87f106a678f070b5dc81106140587eede8ac1d9a57a78b8a7c8 status Resolved
  finalize taskId 2 tx 0xabe8c960a29428866f8e04fd025a4e310f75b4b9dbdb45848a095527a64c7e99 status Accepted
  refund taskId 3 tx 0x8d3fc05ff4af355dbc2a0f465746a66052606da69b938ba8dfa959c0273f36a6 status Refunded
  cancel taskId 4 tx 0x13bd4ab9ab0c9b40346f9597f6fd9d6c5414fde17c82c8955bae248cdb8c55af status Cancelled
ALL EDGE SCENARIOS PASSED
```

Full evidence: [`logs/demo-transcript.log`](logs/demo-transcript.log), [`logs/demo-edge-transcript.log`](logs/demo-edge-transcript.log), [docs/demo.svg](docs/demo.svg), [docs/demo-edge.svg](docs/demo-edge.svg).

## What this proves / does NOT prove

**Proves (command -> evidence)**
- `npm test` -> unit/plugin/script/docs-claims tests pass (mock MCP): `test/*.test.ts` and `test/scripts/*.test.ts` (actions, guards, spend/ledger, runtime/lifecycle, timeouts/locks, docs claims, SVG/transcript, script/e2e helpers). Does **not** run `test:invariants` or `test:consumer`.
- `npm run test:invariants` -> invariant suite passes (`test/invariants/*.test.ts`): spend cap, cumulative ledger, settle accounting, mainnet write gate, redaction, and real-runtime invariants.
- `npm run smoke:mcp` -> real pinned `sic-escrow-mcp` over stdio exposes exactly the expected 15 tools (`tools/list` only; no tool calls, no RPC, no key). Requires `npm run build`.
- `npm run demo` / `npm run demo:edge` -> real MCP + unmodified SIC contracts on fresh local Anvil (31337): end-to-end escrow flows with real txs, exact USDC deltas/conservation, and on-chain revert causes verified independently (MCP+contract demo).
- `npm run demo:eliza` -> two ElizaOS `AgentRuntime` instances settle one task through the plugin actions, with exact USDC deltas (scripted, no LLM).

**Does NOT prove**
- An LLM-driven ElizaOS conversation: `demo:eliza` runs real runtimes and plugin actions, but the script picks each action and its parameters.
- A mainnet write/round-trip transaction by this submission, or any on-chain self-claim.
- That `mainnet:check` was executed in CI/offline review (it is network/registry-required and read-only). `test:consumer` is also network/registry-required (not for offline review), but CI runs it in a separate `consumer-smoke` job.

## Safety claim -> enforcement -> test / evidence

Layer split: dry-run/read-only default is enforced by the MCP server (`sic-escrow-mcp`); this plugin enforces tool allowlist, spend caps/ledger, mainnet write gate, secret redaction, and child-env allowlist before MCP calls.

| Safety claim | Enforcement (code) | Test / evidence |
| --- | --- | --- |
| Read-only/dry-run by default; writes opt-in | MCP server (`sic-escrow-mcp`) enforces dry-run/read-only; writes need `SIC_MCP_ALLOW_WRITES=true` + signing key on MCP server (plugin does not sign) | `src/mcp.ts` (forwards only allowlisted env/config; never sets writes/key), `test/guard.test.ts` + `test/writeActions.test.ts` (no write/key forwarding / no guarded env injection), `npm run smoke:mcp` (read-only `tools/list`, no tx); dry-run/no-send itself is enforced by the external MCP server (not re-proven by this repo) |
| Only known SIC tools are callable | Plugin (`src/guards/limits.ts`: `SIC_TOOL_NAMES`, `assertKnownTool`, `guardedCall`) | `test/guard.test.ts`, `test/invariants/guards.invariants.test.ts` |
| Per-task spend cap on `sic_post_task` (default 5 USDC, fail-closed parse) | `src/guards/limits.ts` (`assertWithinSpendCap`, `SIC_MCP_MAX_TASK_USDC`) | `test/spend.test.ts`, `test/invariants/spend.invariants.test.ts` |
| Cumulative `sic_post_task` spend cap with durable JSONL ledger reservation (fail-closed) | `src/guards/spend.ts` (`SpendTracker`, `SIC_MCP_MAX_TOTAL_USDC`, `SIC_SPEND_LEDGER`) | `test/spend.test.ts`, `test/lock.test.ts`, `test/invariants/spend.invariants.test.ts` |
| Base mainnet (8453) requires explicit `SIC_MAINNET=true` (server opt-in, including read-only); plugin blocks writes on 8453 without `SIC_MAINNET=true` | MCP server opt-in on 8453; plugin `src/guards/limits.ts` (`assertWriteAllowed`), `src/guards/rpc.ts` (`rpcChainId`) | `test/guard.test.ts`, `test/invariants/guards.invariants.test.ts`, `scripts/mainnet-check.ts` (read-only child sets `SIC_MAINNET=true` on 8453) |
| Secret redaction (secret-like env values / 64-hex env values; proxy URL redacted) | `src/guards/redact.ts`, `src/mcp.ts` (redacted errors/stderr) | `test/guard.test.ts`, `test/invariants/guards.invariants.test.ts` |
| MCP child env is allowlisted (explicit SIC config allowlist + small system/proxy allowlist; no full env leak; not a `SIC_*` prefix passthrough) | `src/mcp.ts` (`mcpChildEnv`, `SIC_CHILD_ENV`, `CHILD_ENV_ALLOWLIST`) | `test/runtime.test.ts`, `test/e2e.test.ts` |
| Security controls / key are never read from character settings (only `SIC_RPC_URL`, `SIC_ESCROW_ADDRESS`, `SIC_USDC_ADDRESS` allowed) | `src/service.ts` (`CHARACTER_SETTINGS_ALLOW`, `sicSettingsFromRuntime`) | `test/runtime.test.ts` |
| MCP call timeout is bounded (default 60s, invalid/oversized falls back) | `src/mcp.ts` (`mcpTimeoutMs`, `withTimeout`, `SIC_MCP_TIMEOUT_MS`) | `test/timeout.test.ts` |

## Zero-key read-only mainnet check (network/registry-required)

`npm run mainnet:check` is a read-only proof for Base mainnet: it requires `SIC_RPC_URL`, `SIC_ESCROW_ADDRESS`, `SIC_USDC_ADDRESS` and network access, but **no key and no transaction**. It refuses to run when `SIC_PRIVATE_KEY` or `SIC_MCP_ALLOW_WRITES` is set, confirms the RPC chain id, sets `SIC_MAINNET=true` only for the read-only child process when on chain 8453 (the MCP server requires this opt-in on 8453 even for read-only calls), then calls only read tools (`sic_config`, `sic_list_tasks`, `sic_read_task`) via the pinned `sic-escrow-mcp` package (version pinned to `0.1.0`, invoked via npx; see package.json). This standalone check script uses `npx` for the pinned package; the plugin runtime itself uses the local `node_modules` copy (no `npx` at call time). Read-only, no key, no tx; not executed in CI/offline review.

```bash
SIC_RPC_URL=https://mainnet.base.org \
SIC_ESCROW_ADDRESS=0x6a156bb17046cb941b79ac7691b242163f98a472 \
SIC_USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
npm run mainnet:check
```

Expected output (example): `READ-ONLY MAINNET CHECK OK: no key was used and no transaction was sent.`

## Bounty #111 coverage

| Requirement | Evidence |
| --- | --- |
| Public MIT-licensed repo (own repo) | This repo: [Sobkq/sic-escrow-elizaos](https://github.com/Sobkq/sic-escrow-elizaos), [MIT](LICENSE) |
| One documented demo command with step output | `npm run demo:eliza` (after `npm ci`; runs setup itself): output shows post, claim, submit, accept, exact deltas and `ALL ASSERTIONS PASSED`. Scripted, no LLM; [transcript](logs/demo-eliza-transcript.log). |
| Safe by default | Read-only/dry-run by default (MCP server); writes need `SIC_MCP_ALLOW_WRITES=true` + signing key on MCP server; on 8453 the MCP server requires `SIC_MAINNET=true` (including read-only) and the plugin blocks writes without `SIC_MAINNET=true`; plugin adds allowlist/spend caps/redaction/env allowlist (see [Safety table](#safety-claim---enforcement---test--evidence)) |
| README links (SIC repo / live board / npm) | [SIC escrow](https://github.com/siccfo/sic-escrow) · [Live task board](https://siccfo.github.io/sic-escrow/) · [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp) |
| 15/15 actions | 15 actions mapped 1:1 to `sic-escrow-mcp` tools (see [What it does](#what-it-does), [Plugin integration proof](#plugin-integration-proof)) |
| CI green | [![CI](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml/badge.svg)](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml) · [ci.yml workflow](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml) |
| Submission PR | [siccfo/sic-escrow PR #131](https://github.com/siccfo/sic-escrow/pull/131) |

Note: **no bounty self-claim on-chain**. The demo uses `claim` (worker claims an open task); the plugin also exposes `assign` (`sic_assign_worker`) as a separate action.

## Install

### Plugin (this repo, not published to npm)

Node.js 24+ and npm. From this repo's root:

```bash
npm ci
```

To use the plugin in your own ElizaOS project (Node 24+):

```bash
npm install git+https://github.com/Sobkq/sic-escrow-elizaos.git
```

```ts
import { createSicPlugin } from "@sic/plugin-elizaos";

// runtime is your ElizaOS AgentRuntime
await runtime.registerPlugin(createSicPlugin({ role: "worker" }));
```

The plugin depends on pinned `sic-escrow-mcp`, so it runs the copy from `node_modules` (no network fetch at call time).

### MCP server (published on npm)

The MCP server is published separately as [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp) and can be run directly:

```bash
npx -y sic-escrow-mcp
```
<!-- claim: npx-sic-escrow-mcp -->

## Configuration

The server needs an RPC endpoint and escrow/USDC addresses (env or ElizaOS character settings):

```bash
SIC_RPC_URL=http://127.0.0.1:8545                                        # Anvil, or a Base RPC endpoint
SIC_ESCROW_ADDRESS=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512             # example: fresh Anvil deploy
SIC_USDC_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3               # example: fresh Anvil deploy
```

Chain 8453 (Base mainnet) requires `SIC_MAINNET=true` at the MCP server (including read-only calls); the plugin additionally blocks writes on 8453 without `SIC_MAINNET=true`. Writes additionally require `SIC_MCP_ALLOW_WRITES=true` and a signing key on the MCP server. Full configuration, actions table and role presets: [docs/usage.md](docs/usage.md).

## Security

- Read-only and dry-run by default (MCP server); writes need `SIC_MCP_ALLOW_WRITES=true` and a signing key on the MCP server.
- Plugin-side guards before every MCP call: known `sic_*` tools only, `SIC_MCP_MAX_TASK_USDC` (default 5 USDC) per task, `SIC_MCP_MAX_TOTAL_USDC` (default 10 USDC) cumulative with optional JSONL ledger (`SIC_SPEND_LEDGER`, fail-closed), Base mainnet write gate (plugin blocks writes on 8453 without `SIC_MAINNET=true`; the MCP server also requires `SIC_MAINNET=true` on 8453, including read-only), secret redaction.
- Redaction hides secret-looking env values and any 64-hex **env value** wherever it appears; an arbitrary 64-hex string in MCP output is not redacted unless it equals an env value. Full boundary and known limits: [docs/security.md](docs/security.md).
- The plugin never reads `SIC_PRIVATE_KEY` from character settings, never uses it for signing, and never logs it. If present in the process env, it is forwarded only to the MCP server child process (never used by the plugin itself).
- The MCP child process gets an explicit allowlist of SIC config variables plus a small system/proxy allowlist (not a `SIC_*` prefix passthrough), never the agent's whole environment.

Found a vulnerability? See [SECURITY.md](SECURITY.md) - please don't open a public issue.

## Develop

```bash
npm test            # unit/plugin/script/docs tests (mock MCP): actions, guards, spend, runtime, timeouts/locks, docs claims, svg/transcript, scripts
npm run test:invariants  # spend/ledger/settle/mainnet-gate/redaction + real-runtime invariants
npm run typecheck   # tsc --noEmit
npm run build       # tsc -p tsconfig.build.json -> dist/ (plugin.js, mcp.js + .d.ts declarations)
npm run smoke:mcp   # real pinned MCP server, asserts 15 tool names (needs build; writes logs/mcp-smoke.log)
```

Network/registry-required (not for offline review):
- `npm run test:consumer` - packs and installs the tarball + `sic-escrow-mcp` in a clean temp project (CI uses the registry; local fallback is disabled in CI).
- `npm run mainnet:check` - read-only Base mainnet check (runs pinned `sic-escrow-mcp` via `npx`, no key, no tx); needs `SIC_RPC_URL`/`SIC_ESCROW_ADDRESS`/`SIC_USDC_ADDRESS`.

`npm run build` emits `dist/` (entry `dist/plugin.js`, `dist/mcp.js`, and `.d.ts` declarations including `dist/plugin.d.ts`); `npm run clean` removes it. `npm pack --dry-run` lists the tarball: `dist/`, `docs/`, `README.md`, `LICENSE`, `SECURITY.md`. npm always includes `package.json`, and the `prepack` hook rebuilds `dist/` before every pack or publish. CI matrix and package-content checks: [docs/demos.md](docs/demos.md#ci).
<!-- claim: readme-tarball-files --><!-- claim: prepack-builds -->

## License

[MIT](LICENSE) (c) SIC contributors
