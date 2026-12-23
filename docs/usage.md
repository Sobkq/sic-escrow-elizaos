# Usage

`@sic/plugin-elizaos` exposes the 15 `sic-escrow-mcp` tools as ElizaOS actions.<!-- claim: actions-15 --> The MCP server owns the chain client, the dry-run default and the keys; the plugin only routes calls and adds client-side guards.

## Install

Node.js 24+ and npm, from the package root:

```bash
npm ci
```

`sic-escrow-mcp` is a pinned dependency (`0.1.0`):<!-- claim: mcp-pinned-010 --> the plugin starts the copy in `node_modules` with `node`, never `npx` and never a floating latest version.

## Configuration

The MCP server needs an RPC endpoint and escrow/USDC addresses (the values below are the deterministic addresses of a fresh Anvil deploy from the upstream `script/DeployLocal.s.sol`):

```bash
SIC_RPC_URL=http://127.0.0.1:8545                                        # Anvil, or a Base RPC endpoint
SIC_ESCROW_ADDRESS=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512             # fresh Anvil deploy
SIC_USDC_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3               # fresh Anvil deploy
```

<!-- claim: documented-addresses-well-formed -->

The same names - except `SIC_PRIVATE_KEY`, which the plugin never reads from character settings - can be set in the ElizaOS character settings<!-- claim: private-key-not-from-settings -->; character `SIC_*` settings are merged over `process.env` (explicit plugin options win over both) and only `SIC_*` plus a small system allowlist is forwarded to the MCP child process.

Chain 8453 (Base mainnet) additionally requires `SIC_MAINNET=true`.<!-- claim: mainnet-chain-id-8453 -->

## Use from an agent

```ts
import { sicPlugin } from "@sic/plugin-elizaos";

// Add sicPlugin to your ElizaOS agent's plugins. The sic_mcp service starts the
// pinned stdio MCP client and every SIC_* action calls one MCP tool through it.
```

## Actions

All 15 `sic-escrow-mcp` tools are mapped to actions (5 read, 10 write):<!-- claim: actions-15 --><!-- claim: read-actions-5 --><!-- claim: write-actions-10 -->

| Action | MCP tool | Parameters | What it does |
|---|---|---|---|
| `SIC_READ_TASK` | `sic_read_task` | `taskId` | Read one task (amount, status, poster, worker, deadline). |
| `SIC_LIST_TASKS` | `sic_list_tasks` | - | List every task id with status, amount and parties. |
| `SIC_QUOTE` | `sic_quote` | `amount` or `amountUsdc` | Quote the protocol fee and worker net; locks nothing. |
| `SIC_CONFIG` | `sic_config` | - | Chain, USDC, fee, caps, pause, spend limit, writes flag, signer. |
| `SIC_PREVIEW_RESOLVE` | `sic_preview_resolve` | `taskId`, `workerShareBps` | Preview a dispute split before resolving. |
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

A `taskId` is taken only from the action parameters. The message text is never parsed: "Do NOT accept task 5" cannot trigger `sic_accept`.

## Roles

`createSicPlugin({ role })` returns the same plugin narrowed to one role; the default `sicPlugin` is `role: "all"` (15 actions). Every role keeps the 5 read actions, and the 10 write actions are assigned so an agent only sees what its job needs: `read-only` (5 actions, no writes), `worker` (8: claim, submit, dispute), `poster` (12: post, assign, accept, dispute, refund, cancel, finalize), `arbiter` (6: resolve) and `all` (15). `dispute` is shared by `worker` and `poster` because the contract lets either party open a dispute. An unknown role throws instead of falling back to every tool.<!-- claim: role-action-counts -->

```ts
import { createSicPlugin } from "@sic/plugin-elizaos";

// An agent that only claims, submits and disputes work cannot even see the payout tools.
const workerPlugin = createSicPlugin({ role: "worker" });
```

## Call timeout

Every MCP call has a timeout: 60 s by default, overridable with `SIC_MCP_TIMEOUT_MS` (milliseconds, must be a positive number; unset or invalid values fall back to 60 s).<!-- claim: mcp-timeout-60s --> A lost MCP reply fails the action with a timeout error instead of hanging the agent.

## Read-only Base mainnet check

`npm run mainnet:check` inspects the live deployment with **no key at all**: the script refuses to run when `SIC_PRIVATE_KEY` or `SIC_MCP_ALLOW_WRITES` is set, calls only read tools (`sic_config`, `sic_list_tasks`, `sic_read_task`) and sends no transaction. It launches the pinned server through `npx` (`npx -y sic-escrow-mcp`), never `node` with npx flags.<!-- claim: mainnet-check-npx -->

```bash
SIC_RPC_URL=https://mainnet.base.org \
SIC_ESCROW_ADDRESS=0x6a156bb17046cb941b79ac7691b242163f98a472 \
SIC_USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
npm run mainnet:check
```

<!-- claim: documented-addresses-well-formed --><!-- claim: mainnet-addresses-truth -->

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

<!-- claim: mainnet-check-output -->

`SIC_MAINNET=true` is set only for the read-only child process (the MCP server requires the opt-in even to read chain 8453); it is a flag, not a key. A real mainnet round trip (a write) is not part of this check and needs an explicit user decision.
