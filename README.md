# @sic/plugin-elizaos

[![CI](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml/badge.svg)](https://github.com/Sobkq/sic-escrow-elizaos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](package.json)

ElizaOS plugin that exposes SIC escrow task actions to an agent over MCP (stdio to `npx -y sic-escrow-mcp`). Read-only and dry-run by default.

**Links:** [SIC escrow](https://github.com/siccfo/sic-escrow) · [Live task board](https://siccfo.github.io/sic-escrow/) · [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp)

Each action resolves the `sic_mcp` service from the ElizaOS runtime and calls exactly one `sic-escrow-mcp` tool. The MCP server owns the chain client, the dry-run default and the keys; the plugin never signs anything, and it adds its own client-side guards on top (tool allowlist, spend cap, Base mainnet gate for writes, secret redaction - see [Security](#security)).

## Install

Node.js 24+ (see [CI](#ci)) and npm. From this directory (not published yet):

```bash
npm ci
```

The plugin starts the published MCP server `sic-escrow-mcp` over stdio; no extra binary is needed. The server needs an RPC endpoint and escrow/USDC addresses (the values below are the deterministic addresses of a fresh Anvil deploy from the upstream `script/DeployLocal.s.sol`):

```bash
SIC_RPC_URL=http://127.0.0.1:8545                                        # Anvil, or a Base RPC endpoint
SIC_ESCROW_ADDRESS=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512             # fresh Anvil deploy
SIC_USDC_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3               # fresh Anvil deploy
```

Chain 8453 (Base mainnet) additionally requires `SIC_MAINNET=true`.

Use it from an agent:

```ts
import { sicPlugin } from "@sic/plugin-elizaos";

// Add sicPlugin to your ElizaOS agent's plugins. The sic_mcp service starts the
// stdio MCP client (npx -y sic-escrow-mcp) and every SIC_* action calls one MCP
// tool through it.
```

## Quickstart

One command, from this package's root (after `npm ci`; needs Foundry and the upstream checkout - see [Demo requirements](#demo-requirements)):

```bash
npm run demo
# inside the sic-escrow monorepo: npm run demo --prefix local/integrations/elizaos
```

Both demos accept `--no-write` (`npm run demo -- --no-write`): every assertion still runs, but the tracked transcripts and SVGs are left untouched - use it in CI or when you do not want artifact churn in `git status`.

It starts a fresh Anvil, deploys the unmodified upstream `script/DeployLocal.s.sol`, runs two agents (poster and worker) through `post -> claim -> submit -> accept` over two `sic-escrow-mcp` servers with separate signer keys, shows two negative paths, asserts exact USDC deltas and ends with `ALL ASSERTIONS PASSED`.

The lifecycle edge branches (dispute/resolve, finalize, refund, cancel) are covered by:

```bash
npm run demo:edge
```

### Visual demo

Both transcripts are rendered to SVG from the real run - no hand-drawn screenshot. A passing `npm run demo` / `npm run demo:edge` rewrites the transcripts and the images below as one transaction (staged temp files, backups and a rollback, so a failed run never leaves a partial overwrite); pass `--no-write` to skip it. `npm run svg -- demo-transcript.log docs/demo.svg "npm run demo"` regenerates one from a committed transcript.

![Two-agent Anvil demo: post, claim, submit, accept with exact USDC deltas](docs/demo.svg)

![Edge-scenario demo: dispute/resolve, finalize, refund, cancel](docs/demo-edge.svg)

### Read-only Base mainnet check

Inspects the live deployment with **no key at all**: the script refuses to run when `SIC_PRIVATE_KEY` or `SIC_MCP_ALLOW_WRITES` is set, calls only read tools (`sic_config`, `sic_list_tasks`, `sic_read_task`) and sends no transaction.

```bash
SIC_RPC_URL=https://mainnet.base.org \
SIC_ESCROW_ADDRESS=0x6a156bb17046cb941b79ac7691b242163f98a472 \
SIC_USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
npm run mainnet:check
```

Verified on 2026-12-21 against chain 8453. Excerpt of the real output:

```text
rpc chain id: 8453
chain 8453: SIC_MAINNET=true set for the read-only child process
sic_config:
  "version": "SICEscrow-0.3.0",
  "feeBps": 50,
  "maxTaskAmountUsdc": "100.000000",
  "maxTotalEscrowedUsdc": "1000.000000",
  "writesEnabled": false,
  "signer": null,
sic_list_tasks: 9 task(s) - ids 1, 2, 3, 4, 5, 6, 7, 8, 9
READ-ONLY MAINNET CHECK OK: no key was used and no transaction was sent.
```

`SIC_MAINNET=true` is set only for the read-only child process (the MCP server requires the opt-in even to read chain 8453); it is a flag, not a key. A real mainnet round trip (a write) is not part of this check and needs an explicit user decision.

## Actions

All 15 `sic-escrow-mcp` tools are mapped to actions (5 read, 10 write):

| Action | MCP tool | Parameters | What it does |
|---|---|---|---|
| `SIC_READ_TASK` | `sic_read_task` | `taskId` | Read one task (amount, status, poster, worker, deadline). |
| `SIC_LIST_TASKS` | `sic_list_tasks` | - | List every task id with status, amount and parties. |
| `SIC_QUOTE` | `sic_quote` | `amount` or `amountUsdc` | Quote the protocol fee and worker net; locks nothing. |
| `SIC_CONFIG` | `sic_config` | - | Chain, USDC, fee, caps, pause, spend limit, writes flag, signer. |
| `SIC_PREVIEW_RESOLVE` | `sic_preview_resolve` | `taskId`, `workerBps` | Preview a dispute split before resolving. |
| `SIC_POST_TASK` | `sic_post_task` | `spec`, `amount` or `amountUsdc`, `deadline` or `inSeconds`, optional `worker` | Lock USDC in a new task; `worker` assigns atomically. |
| `SIC_ASSIGN_WORKER` | `sic_assign_worker` | `taskId`, `worker` | Poster assigns a specific worker to an open task. |
| `SIC_CLAIM_TASK` | `sic_claim` | `taskId` | Claim an open task as the MCP signer. |
| `SIC_SUBMIT_RESULT` | `sic_submit` | `taskId`, `result` | Submit the work result (text or 0x bytes32 hash). |
| `SIC_ACCEPT_TASK` | `sic_accept` | `taskId` | Poster accepts: pays worker and fee. |
| `SIC_DISPUTE_TASK` | `sic_dispute` | `taskId`, `reason` | Poster or worker opens a dispute in the review window. |
| `SIC_REFUND_TASK` | `sic_refund` | `taskId` | After the deadline: return the escrow to the poster. |
| `SIC_CANCEL_TASK` | `sic_cancel` | `taskId` | Poster cancels an unclaimed task; full refund. |
| `SIC_FINALIZE_TASK` | `sic_finalize` | `taskId` | After the review window: permissionless payout. |
| `SIC_RESOLVE_DISPUTE` | `sic_resolve` | `taskId`, `workerShareBps` | Arbiter settles a dispute by worker share. |

### Roles

`createSicPlugin({ role })` returns the same plugin narrowed to one role; the default `sicPlugin` is `role: "all"` (15 actions). Every role keeps the 5 read actions, and the 10 write actions are assigned so an agent only sees what its job needs: `read-only` (5 actions, no writes), `worker` (8: claim, submit, dispute), `poster` (12: post, assign, accept, dispute, refund, cancel, finalize), `arbiter` (6: resolve) and `all` (15). `dispute` is shared by `worker` and `poster` because the contract lets either party open a dispute. An unknown role throws instead of falling back to every tool.

```ts
import { createSicPlugin } from "@sic/plugin-elizaos";

// An agent that only claims, submits and disputes work cannot even see the payout tools.
const workerPlugin = createSicPlugin({ role: "worker" });
```

### Call timeout

Every MCP call has a timeout: 60 s by default, overridable with `SIC_MCP_TIMEOUT_MS` (milliseconds, must be a positive number; unset or invalid values fall back to 60 s). A lost MCP reply fails the action with a timeout error instead of hanging the agent.

## Security

- Read-only and dry-run by default: the plugin never sets `SIC_MCP_ALLOW_WRITES`, `SIC_PRIVATE_KEY` or `SIC_MAINNET`; it only passes the environment through. Without `SIC_MCP_ALLOW_WRITES=true` and a signing key on the MCP server, write tools return a dry-run preview and send no transaction.
- Client-side defense in depth: every call through the plugin's `sic_mcp` service is guarded before it reaches the MCP server - only the 15 known `sic_*` tools, a 5 USDC spend cap on `sic_post_task` (`SIC_MCP_MAX_TASK_USDC`, both `amount` and `amountUsdc` are checked; an amount that is present but cannot be parsed is refused, fail closed), a Base mainnet gate for write tools (chain 8453 requires `SIC_MAINNET=true`; an unreadable chain id fails closed), and redaction of secret env values from result text and error messages.
- Redaction boundary: values of secret-looking env names (`*PRIVATE*`, `*SECRET*`, `*TOKEN*`, `*API_KEY*`, `*PASSWORD*`...) and any 64-hex value are hidden wherever they appear; names ending in `_KEY`, `_TOKEN`, `_SECRET` or `_PRIVATE_KEY` are secret whatever the value length; endpoint URLs (`SIC_RPC_URL`...) keep only their origin - the host stays for diagnosis, path and query are dropped because they often embed an API key. Matching covers the raw value, its 0x-less form and its URL-encoded/URL-decoded forms, and the path/query parts of endpoint URLs are matched as standalone secrets too. Known limits: values shorter than 8 characters are only matched as whole tokens (a bare substring match would mangle every word), and a one-character value cannot be redacted.
- Private keys live only in the MCP server environment - never in this plugin, its config, its logs or its tests.
- The server refuses tasks above `SIC_MCP_MAX_TASK_USDC` (default 5 USDC) and above the on-chain per-task/TVL caps.
- Base mainnet (chain 8453) needs an explicit `SIC_MAINNET=true`.
- Tests use a mock MCP caller and a fake fetch only: no server, no chain, no keys. The guards (allowlist, spend cap, mainnet gate, redaction) have their own suite in `test/guards.test.ts`.

To allow writes (demo on Anvil only):

```bash
SIC_MCP_ALLOW_WRITES=true
SIC_PRIVATE_KEY=0x...   # an Anvil account; never commit it
```

Found a vulnerability? See [SECURITY.md](SECURITY.md) - please don't open a public issue.

## Demos

### Demo requirements

- Node.js 24+ and npm (the demos are `tsx scripts/demo.ts` / `tsx scripts/demo-edge.ts` from this package).
- Foundry (`anvil`, `forge`, `cast`) in `PATH`. On Windows: `$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"`.
- The upstream checkout at `work/upstream/sic-escrow` with Foundry deps under `lib/` (the deploy script is used as-is, never modified).
- Network access on the first run so `npx` can fetch `sic-escrow-mcp@0.1.0`.

All keys in the demos are public Foundry Anvil development keys (#0 deployer, #1 treasury, #2 arbiter, #3 poster, #4 worker); the demos refuse any chain other than 31337.

### Two-agent happy path

`npm run demo` starts a fresh Anvil (chain 31337), deploys the unmodified upstream `script/DeployLocal.s.sol`, starts **two** `sic-escrow-mcp@0.1.0` servers with separate signer keys (poster and worker), and settles one 1 USDC task: `post -> claim -> submit -> accept`. It also shows two negative paths (accept before submit, poster claiming their own task) and asserts exact USDC deltas (poster `-1.000000`, worker `+0.995000`, treasury `+0.005000`, escrow `0`). It ends with `ALL ASSERTIONS PASSED` and writes `demo-transcript.log` (versions, tx hashes, exact deltas). Override the Anvil port with `SIC_DEMO_PORT`.

### Edge-scenario demo

`npm run demo:edge` uses the same harness but walks the lifecycle branches a happy path never reaches. It starts a fresh Anvil (port 18546, `SIC_DEMO_EDGE_PORT` to override), deploys the unmodified upstream script, and runs **three** `sic-escrow-mcp@0.1.0` signers (poster #3, worker #4, arbiter #2). Each scenario is its own task, and each asserts exact USDC deltas (zero tolerance, sign included) plus USDC conservation:

| Scenario | What it proves | Exact deltas |
|---|---|---|
| dispute -> resolve | worker disputes a submission; the arbiter settles at 60% | poster `-0.600000`, worker `+0.597000`, treasury `+0.003000`, escrow `0` |
| finalize | poster never accepts; after the review window anyone finalizes and the worker is paid | poster `-1.000000`, worker `+0.995000`, treasury `+0.005000`, escrow `0` |
| refund | deadline passes with no claim; the full escrow returns to the poster | all `0` (the 1 USDC lock is asserted mid-scenario) |
| cancel | poster cancels an unclaimed task; the full escrow returns | all `0` (the 1 USDC lock is asserted mid-scenario) |

Chain time is moved with `evm_increaseTime` + `evm_mine` (the 3-day review window and short task deadlines), so the finalize/refund branches are real transactions, not mocks. It also asserts the reverts that guard each branch (resolve before dispute, resolve by a non-arbiter, finalize before the review window, refund while submitted, dispute after the review window, refund before the deadline, cancel by a non-poster) and writes `demo-edge-transcript.log` with versions, tx hashes and exact deltas.

## Develop

```bash
npm test          # unit tests (mock MCP): actions, validation, lifecycle, guards
npm run typecheck # tsc --noEmit
npm run build     # tsc -p tsconfig.build.json -> dist/ (plugin.js + .d.ts declarations)
npm run svg -- demo-transcript.log docs/demo.svg "npm run demo" # transcript -> terminal-style SVG
npm run smoke:mcp # starts the real MCP server, asserts tool names, writes mcp-smoke.log
```

`npm run build` emits `dist/` (entry `dist/plugin.js`, types `dist/plugin.d.ts`); `npm run clean` removes it. `npm pack --dry-run` lists the tarball: `dist/`, `README.md`, `LICENSE`, `SECURITY.md` and `package.json`.

## CI

`.github/workflows/ci.yml` runs `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and a package-content assertion (`npm pack --dry-run --json` must contain `dist/plugin.js`, `dist/plugin.d.ts`, `README.md`, `LICENSE` and `SECURITY.md`).

Matrix rationale: `@elizaos/core` - a runtime dependency imported by `src/service.ts` - declares `engines.node >= 24`, so Node 20/22 are unsupported legs and were dropped. The matrix is Node 24 (the declared floor and oldest LTS) and Node 26 (the current LTS line, used for local verification); this package's own `engines` mirrors the floor (`>=24`).

The workflow uses no secrets and never starts `sic-escrow-mcp` (the unit tests use a mock MCP caller); the smoke test stays manual because it needs network and the real server - pin it with `SIC_MCP_ARGS="-y sic-escrow-mcp@0.1.0"` when reproducibility matters. The workflow assumes this directory is the repository root (the package's own repo).

CI is green on GitHub for both Node 24 and Node 26 (see the Actions page: https://github.com/Sobkq/sic-escrow-elizaos/actions): every step (`npm ci`, `npm run typecheck`, `npm test`, `npm run build`, package-content assertion) passed on both legs.

## License

[MIT](LICENSE) © SIC contributors
